import { Pool, types } from 'pg';
import fs from 'fs';
import path from 'path';
import { loadEnv } from './config/loadEnv';
import logger from './lib/logger';
import { nodeTimeZone, pgTimeZoneOptions } from './lib/dbTimeZone';
import { CONSULTATION_MIGRATIONS } from './modules/consultations/schema';

loadEnv();

// Return DATE columns as plain 'YYYY-MM-DD' strings instead of JavaScript Date objects.
// This prevents timezone-related date shifts (e.g. '2026-03-09' → '2026-03-08T23:00:00.000Z').
types.setTypeParser(1082, (val: string) => val);

// Return TIMESTAMP (without time zone, OID 1114) columns as naive local ISO strings
// ('YYYY-MM-DDTHH:mm:ss', no 'Z', fractional seconds stripped) instead of JS Date
// objects. pg would otherwise build a Date in server-local time that serializes to a
// UTC ISO string in JSON, shifting appointment times by the server's UTC offset.
types.setTypeParser(1114, (val: string) => val.replace(' ', 'T').replace(/\.\d+$/, ''));

if (!process.env.POSTGRES_PASSWORD) {
    if (process.env.NODE_ENV === 'production') {
        logger.error('db.missing_password', {
            message: 'POSTGRES_PASSWORD is not set. Refusing to start in production with the default password : set it in your .env file.',
        });
        process.exit(1);
    }
    logger.warn('db.missing_password', {
        message: 'POSTGRES_PASSWORD is not set : falling back to default (development only). Set it in your .env file.',
    });
}

// Keep CURRENT_TIMESTAMP defaults in the same zone as the Date parameters node-pg
// sends, whatever TimeZone the database was initialized with (see lib/dbTimeZone).
const sessionTimeZone = nodeTimeZone();
const timeZoneOptions = pgTimeZoneOptions(sessionTimeZone);
if (!timeZoneOptions) {
    logger.warn('db.timezone_not_applied', {
        message: `Time zone "${sessionTimeZone}" was not passed to PostgreSQL : stored times follow the database default.`,
    });
}

const pool = new Pool({
    options: timeZoneOptions,
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '5432'),
    database: process.env.POSTGRES_DB || 'opencare',
    user: process.env.POSTGRES_USER || 'opencare',
    password: process.env.POSTGRES_PASSWORD || 'changeme',
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000,
});

pool.on('error', (err) => {
    logger.error('db.pool_error', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error && process.env.NODE_ENV !== 'production' ? err.stack : undefined,
    });
    process.exit(-1);
});

export const query = async (text: string, params?: any[]) => {
    const start = Date.now();
    const operation = text.trim().split(/\s+/)[0]?.toUpperCase() || 'UNKNOWN';

    try {
        const res = await pool.query(text, params);
        const duration = Date.now() - start;
        logger.debug('db.query', {
            operation,
            durationMs: duration,
            rows: res.rowCount ?? 0,
            hasParams: Array.isArray(params) && params.length > 0,
        });
        return res;
    } catch (error) {
        logger.error('db.query_error', {
            operation,
            error: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error && process.env.NODE_ENV !== 'production' ? error.stack : undefined,
        });
        throw error;
    }
};

export const getClient = async () => {
    const client = await pool.connect();
    const query = client.query.bind(client);
    const release = client.release.bind(client);

    // Set a timeout of 5 seconds, after which we will log this client's last query
    const timeout = setTimeout(() => {
        logger.warn('db.client_checkout_timeout', { timeoutMs: 5000 });
    }, 5000);

    // Monkey patch the query method to keep track of the last query executed
    client.query = ((...args: Parameters<typeof query>) => {
        return query(...args);
    }) as typeof client.query;

    client.release = () => {
        clearTimeout(timeout);
        return release();
    };

    return client;
};

/**
 * Bootstrap: on a fresh database, apply schema.sql in one shot.
 * Detection is based on the core table care_circles.
 */
const bootstrapSchema = async () => {
    const check = await pool.query("SELECT to_regclass('public.care_circles') AS t");
    if (check.rows[0]?.t) return false;

    // Dev/Docker: server/schema.sql a cote de src|dist. Installateur Windows:
    // schema.sql a la racine de l'app (un niveau au-dessus du dossier server).
    const candidates = [
        path.resolve(__dirname, '..', 'schema.sql'),
        path.resolve(__dirname, '..', '..', 'schema.sql'),
    ];
    const schemaPath = candidates.find((p) => fs.existsSync(p));
    if (!schemaPath) {
        throw new Error(`schema.sql introuvable (cherche: ${candidates.join(', ')})`);
    }
    const sql = fs.readFileSync(schemaPath, 'utf-8');
    logger.info('db.bootstrap_start', { schemaPath });
    await pool.query(sql);
    logger.info('db.bootstrap_complete');
    return true;
};

export const runMigrations = async () => {
    // Keep migrations idempotent so startup works on existing installations.
    logger.info('db.migrations_start');

    await bootstrapSchema();

    // OpenCare repart d'un schema neuf (schema.sql). Les migrations futures
    // s'ajoutent ici, idempotentes, dans l'ordre chronologique.
    const migrations: string[] = [
        // Mot de passe oublie : jetons de reinitialisation (hache SHA-256 pour la
        // verification, copie chiffree uniquement en remise par un admin du cercle)
        // et horodatage du dernier changement pour invalider les sessions ouvertes.
        `CREATE TABLE IF NOT EXISTS password_resets (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            token_encrypted TEXT,
            delivery VARCHAR(20) NOT NULL DEFAULT 'email'
                CHECK (delivery IN ('email', 'admin')),
            expires_at TIMESTAMP NOT NULL,
            used_at TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id);`,
        `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP;`,
        // Medicaments pour l'experience patient (cf. schema.sql) : quantite et unite
        // par horaire, medicaments "si besoin", repas, motif, aspect, source de
        // confirmation. Les prises existantes recuperent la quantite de leur horaire.
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS prn BOOLEAN NOT NULL DEFAULT FALSE;`,
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS with_food VARCHAR(10);`,
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS reason TEXT;`,
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS appearance TEXT;`,
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS active_ingredient VARCHAR(255);`,
        `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'medications_with_food_check') THEN
                ALTER TABLE medications ADD CONSTRAINT medications_with_food_check
                    CHECK (with_food IN ('with', 'without', 'any'));
            END IF;
        END $$;`,
        // E55: Gruppe im gedruckten Medikamentenplan, alle vorhandenen Medikamente einmal Dauermedikation
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS plan_group VARCHAR(10) NOT NULL DEFAULT 'regular';`,
        `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'medications_plan_group_check') THEN
                ALTER TABLE medications ADD CONSTRAINT medications_plan_group_check
                    CHECK (plan_group IN ('regular', 'special'));
            END IF;
        END $$;`,
        `ALTER TABLE medication_schedules ADD COLUMN IF NOT EXISTS quantity NUMERIC(6,2) NOT NULL DEFAULT 1;`,
        `ALTER TABLE medication_schedules ADD COLUMN IF NOT EXISTS unit VARCHAR(20);`,
        // false = nur Tageszeit (Morgens, Mittags ...), Uhrzeit ist dann ein Standardwert für Erinnerungen
        `ALTER TABLE medication_schedules ADD COLUMN IF NOT EXISTS time_fixed BOOLEAN NOT NULL DEFAULT TRUE;`,
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS confirmed_source VARCHAR(20);`,
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS quantity NUMERIC(6,2);`,
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS unit VARCHAR(20);`,
        // Quelle 'self' (betreute Person bestaetigt selbst): Regel bei Bedarf neu anlegen.
        `DO $$ BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_constraint
                WHERE conname = 'medication_intakes_confirmed_source_check'
                  AND pg_get_constraintdef(oid) LIKE '%self%'
            ) THEN
                ALTER TABLE medication_intakes DROP CONSTRAINT IF EXISTS medication_intakes_confirmed_source_check;
                ALTER TABLE medication_intakes ADD CONSTRAINT medication_intakes_confirmed_source_check
                    CHECK (confirmed_source IN ('caregiver', 'kiosk', 'phone', 'link', 'self'));
            END IF;
        END $$;`,
        `UPDATE medication_intakes i SET quantity = s.quantity, unit = s.unit
         FROM medication_schedules s
         WHERE i.schedule_id = s.id AND i.quantity IS NULL;`,
        // Appareils patient (kiosk ou telephone) avec identite propre, et codes
        // d'appairage a usage unique (cf. schema.sql).
        `ALTER TABLE kiosk_devices ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'kiosk';`,
        `ALTER TABLE kiosk_devices ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL;`,
        `ALTER TABLE kiosk_devices ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMP;`,
        `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kiosk_devices_kind_check') THEN
                ALTER TABLE kiosk_devices ADD CONSTRAINT kiosk_devices_kind_check CHECK (kind IN ('kiosk', 'phone'));
            END IF;
        END $$;`,
        `CREATE TABLE IF NOT EXISTS kiosk_pairings (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            code VARCHAR(8) UNIQUE NOT NULL,
            kind VARCHAR(10) NOT NULL DEFAULT 'kiosk' CHECK (kind IN ('kiosk', 'phone')),
            name VARCHAR(100) NOT NULL,
            created_by UUID REFERENCES users(id) ON DELETE SET NULL,
            expires_at TIMESTAMP NOT NULL,
            consumed_at TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_kiosk_pairings_circle ON kiosk_pairings(circle_id);`,
        // Visites declarees depuis le mode Kiosk (bouton "Visiteur", cf. schema.sql).
        `CREATE TABLE IF NOT EXISTS visits (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            visitor_type VARCHAR(20) NOT NULL DEFAULT 'other'
                CHECK (visitor_type IN ('family', 'friend', 'caregiver', 'nurse', 'doctor', 'other')),
            visitor_name VARCHAR(100) NOT NULL,
            member_id UUID REFERENCES circle_members(id) ON DELETE SET NULL,
            device_id UUID REFERENCES kiosk_devices(id) ON DELETE SET NULL,
            checked_in_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            checked_out_at TIMESTAMP,
            note TEXT,
            journal_entry_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_visits_circle_in ON visits(circle_id, checked_in_at DESC);`,
        // Exceptions d'occurrence des evenements recurrents (cf. schema.sql).
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS exceptions JSONB NOT NULL DEFAULT '[]'::jsonb;`,
        // Fork: Teilnehmende ohne Konto, Hin- und Rückfahrt mit Fahrer.
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS guests JSONB NOT NULL DEFAULT '[]'::jsonb;`,
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS travel_to_minutes SMALLINT;`,
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS travel_back_minutes SMALLINT;`,
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS driver_to TEXT;`,
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS driver_back TEXT;`,
        // Fork: Mitnehmen (freier Text) und Begleitung nötig.
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS take_along TEXT;`,
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS companion_needed BOOLEAN;`,
        `ALTER TABLE events ALTER COLUMN companion_needed DROP NOT NULL;`,
        `ALTER TABLE events ALTER COLUMN companion_needed DROP DEFAULT;`,
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS travel_needed BOOLEAN;`,
        // Ganztägige Termine (00:00 bis 23:59 gespeichert, ohne Uhrzeit angezeigt).
        `ALTER TABLE events ADD COLUMN IF NOT EXISTS all_day BOOLEAN NOT NULL DEFAULT FALSE;`,
        // E60: neue Terminart "doctor" (Arzt) neben "medical". Bestehende Termine bleiben unveraendert.
        // Dazu "standby" (Bereitschaft).
        `ALTER TABLE events DROP CONSTRAINT IF EXISTS events_category_check;`,
        `ALTER TABLE events ADD CONSTRAINT events_category_check CHECK (category IN ('visit', 'medical', 'doctor', 'nurse', 'aide', 'standby', 'other'));`,
        // Fork: Aufgaben auch an Personen ohne Konto (freie Namen).
        `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assigned_names JSONB NOT NULL DEFAULT '[]'::jsonb;`,
        // Stock de medicaments et seuil de renouvellement.
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS stock_quantity NUMERIC(8, 2);`,
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS stock_alert_threshold NUMERIC(8, 2);`,
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS stock_updated_at TIMESTAMP;`,
        // Seuils d'alerte sur les constantes.
        `CREATE TABLE IF NOT EXISTS vital_thresholds (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            type VARCHAR(20) NOT NULL
                CHECK (type IN ('weight', 'bp', 'pain', 'mood', 'temperature', 'glucose')),
            min_value NUMERIC(8, 2),
            max_value NUMERIC(8, 2),
            min_value2 NUMERIC(8, 2),
            max_value2 NUMERIC(8, 2),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_vital_thresholds_circle_type ON vital_thresholds(circle_id, type);`,
        // Suivi de lecture des messages.
        `CREATE TABLE IF NOT EXISTS message_reads (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            peer_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
            last_read_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_message_reads_circle_thread ON message_reads(circle_id, user_id, COALESCE(peer_user_id, '00000000-0000-0000-0000-000000000000'::uuid));`,
        // Escalade des alertes (cf. schema.sql).
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS reminded_patient_at TIMESTAMP;`,
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS escalated_primary_at TIMESTAMP;`,
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS escalated_secondary_at TIMESTAMP;`,
        `CREATE TABLE IF NOT EXISTS escalation_rules (
            circle_id UUID PRIMARY KEY REFERENCES care_circles(id) ON DELETE CASCADE,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            med_patient_min INTEGER NOT NULL DEFAULT 15,
            med_primary_min INTEGER NOT NULL DEFAULT 30,
            med_secondary_min INTEGER NOT NULL DEFAULT 60,
            help_ack_min INTEGER NOT NULL DEFAULT 10,
            primary_member_ids JSONB NOT NULL DEFAULT '[]',
            secondary_member_ids JSONB NOT NULL DEFAULT '[]',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE TABLE IF NOT EXISTS help_requests (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            journal_entry_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
            source VARCHAR(20) NOT NULL DEFAULT 'kiosk',
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            acknowledged_at TIMESTAMP,
            acknowledged_by UUID REFERENCES users(id) ON DELETE SET NULL,
            escalated_at TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_help_requests_circle_open ON help_requests(circle_id, created_at DESC);`,
        // Plan de soins (consignes de la famille, cf. schema.sql).
        `CREATE TABLE IF NOT EXISTS care_plans (
            circle_id UUID PRIMARY KEY REFERENCES care_circles(id) ON DELETE CASCADE,
            sections JSONB NOT NULL DEFAULT '{}',
            updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        // Suivi canicule / fortes chaleurs (cf. schema.sql). Idempotent: la table
        // existe deja sur une installation neuve (bootstrapSchema), absente sur
        // une mise a jour. Le trigger est garde par une recherche pg_trigger.
        `CREATE TABLE IF NOT EXISTS heatwave_settings (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID UNIQUE NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            active BOOLEAN NOT NULL DEFAULT FALSE,
            level VARCHAR(10) NOT NULL DEFAULT 'orange' CHECK (level IN ('orange', 'red')),
            reminder_times JSONB NOT NULL DEFAULT '["10:00","14:00","17:00"]',
            activated_at TIMESTAMP,
            activated_by UUID REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_heatwave_settings_updated_at') THEN
                CREATE TRIGGER update_heatwave_settings_updated_at BEFORE UPDATE ON heatwave_settings
                    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
            END IF;
        END $$;`,
        // Compagnon de conversation: drapeau distinct de ai_settings.enabled (cf. schema.sql).
        `ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS companion_enabled BOOLEAN NOT NULL DEFAULT false;`,
        // Foyer (couple): regroupement de cercles par household_id partage (cf. schema.sql).
        `ALTER TABLE care_circles ADD COLUMN IF NOT EXISTS household_id UUID;`,
        `CREATE INDEX IF NOT EXISTS idx_care_circles_household ON care_circles(household_id) WHERE household_id IS NOT NULL;`,
        // Nom de foyer editable (cf. schema.sql). household_id reference households.id.
        `CREATE TABLE IF NOT EXISTS households (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            name VARCHAR(255),
            created_by UUID REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_households_updated_at') THEN
                CREATE TRIGGER update_households_updated_at BEFORE UPDATE ON households
                    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
            END IF;
        END $$;`,
        // Types d'aides propres a chaque cercle (settings.aid_types) : le type
        // d'une aide devient un texte libre, valide par le serveur, et non plus
        // un des quatre types francais.
        `ALTER TABLE aid_records DROP CONSTRAINT IF EXISTS aid_records_type_check;`,
        `ALTER TABLE aid_records ALTER COLUMN type TYPE VARCHAR(40);`,
        // Fork: Puls bei der Blutdruckmessung, mit eigenem Normalbereich
        `ALTER TABLE vitals ADD COLUMN IF NOT EXISTS pulse NUMERIC(8, 2);`,
        `ALTER TABLE vital_thresholds ADD COLUMN IF NOT EXISTS min_pulse NUMERIC(8, 2);`,
        `ALTER TABLE vital_thresholds ADD COLUMN IF NOT EXISTS max_pulse NUMERIC(8, 2);`,
        // Fork: einmalige Erinnerung bei niedrigem Vorrat (lib/stockAlerts.ts)
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS stock_alert_sent_at TIMESTAMP;`,
        // Fork: Meldung bei fehlgeschlagener Sicherung (lib/backupAlerts.ts), eine Zeile
        `CREATE TABLE IF NOT EXISTS backup_alert_state (
            id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            problem VARCHAR(20),
            alerted_at TIMESTAMP
        );`,
        `INSERT INTO backup_alert_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`,
        // Fork, Block E: gesendete Erinnerungen pro Termin-Vorkommen bzw. Tag und Person
        // (lib/reminderScheduler.ts, lib/vitalReminders.ts). Der Primaerschluessel
        // verhindert doppelte Erinnerungen, auch bei Serien und doppelten Zeittakten.
        `CREATE TABLE IF NOT EXISTS reminder_log (
            kind VARCHAR(40) NOT NULL,
            ref_id UUID NOT NULL,
            slot VARCHAR(40) NOT NULL,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (kind, ref_id, slot, user_id)
        );`,
        `CREATE INDEX IF NOT EXISTS idx_reminder_log_created ON reminder_log(created_at);`,
        // Fork, Block E: Messwert-Erinnerung an die betreute Person (Blutzucker, Gewicht),
        // Hinweis an die Familie, wenn nach 2 Stunden noch kein Wert eingetragen ist.
        // changed_at: letzte Aenderung von Ein/Aus oder Uhrzeit (heute erst ab dann erinnern).
        `CREATE TABLE IF NOT EXISTS vital_reminders (
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            type VARCHAR(20) NOT NULL CHECK (type IN ('glucose', 'weight')),
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            remind_time TIME NOT NULL DEFAULT '07:30',
            note VARCHAR(80),
            changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (circle_id, type)
        );`,
        // Fork, Block E: bis zu 6 Uhrzeiten je Messwert, je Uhrzeit ein Hinweis
        // (lib/vitalReminders.ts). vital_reminders.remind_time und note halten nur noch
        // die erste Uhrzeit (Altbestand). changed_at je Uhrzeit: heute erst ab dann erinnern.
        `CREATE TABLE IF NOT EXISTS vital_reminder_times (
            circle_id UUID NOT NULL,
            type VARCHAR(20) NOT NULL,
            remind_time TIME NOT NULL,
            note VARCHAR(80),
            changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (circle_id, type, remind_time),
            FOREIGN KEY (circle_id, type) REFERENCES vital_reminders(circle_id, type) ON DELETE CASCADE
        );`,
        // Uebernahme der bisherigen einen Uhrzeit. Speichern laesst nie null Uhrzeiten zu,
        // daher greift das nur einmal je Messwert.
        `INSERT INTO vital_reminder_times (circle_id, type, remind_time, note, changed_at)
         SELECT vr.circle_id, vr.type, vr.remind_time, vr.note, vr.changed_at
         FROM vital_reminders vr
         WHERE NOT EXISTS (SELECT 1 FROM vital_reminder_times t
                           WHERE t.circle_id = vr.circle_id AND t.type = vr.type);`,
        // Arztgespraech-Modul (Fork), siehe modules/consultations/schema.ts
        ...CONSULTATION_MIGRATIONS,
        // Fork, Rollen E10: viewer entfaellt, neu recipient ("Betreute Person").
        // Bestehende viewer-Mitglieder und -Einladungen werden entfernt
        // (Entscheidung vom 8. November). Laeuft nur, solange die CHECK-Bedingung
        // recipient noch nicht kennt.
        `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'circle_members_role_check'
                           AND pg_get_constraintdef(oid) LIKE '%recipient%') THEN
                DELETE FROM circle_members WHERE role = 'viewer';
                ALTER TABLE circle_members DROP CONSTRAINT IF EXISTS circle_members_role_check;
                ALTER TABLE circle_members ADD CONSTRAINT circle_members_role_check
                    CHECK (role IN ('admin', 'family', 'professional', 'neighbor', 'recipient'));
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'circle_invites_role_check'
                           AND pg_get_constraintdef(oid) LIKE '%recipient%') THEN
                DELETE FROM circle_invites WHERE role = 'viewer';
                ALTER TABLE circle_invites DROP CONSTRAINT IF EXISTS circle_invites_role_check;
                ALTER TABLE circle_invites ADD CONSTRAINT circle_invites_role_check
                    CHECK (role IN ('admin', 'family', 'professional', 'neighbor', 'recipient'));
            END IF;
        END $$;`,
        // Fork, Anmeldung E18: Benutzername statt E-Mail. Alte Konten bekommen ihren
        // Namen als Benutzernamen, wenn er eindeutig ist, sonst die bisherige Adresse.
        // Danach wird die E-Mail-Spalte entfernt. Laeuft nur, solange sie existiert.
        `DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email') THEN
                ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(255);
                UPDATE users u SET username = regexp_replace(btrim(u.name), '\\s+', ' ', 'g')
                    WHERE u.username IS NULL
                      AND (SELECT COUNT(*) FROM users x
                           WHERE LOWER(regexp_replace(btrim(x.name), '\\s+', ' ', 'g'))
                               = LOWER(regexp_replace(btrim(u.name), '\\s+', ' ', 'g'))) = 1;
                UPDATE users SET username = email WHERE username IS NULL;
                ALTER TABLE users ALTER COLUMN username SET NOT NULL;
                ALTER TABLE users DROP COLUMN email;
            END IF;
        END $$;`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users (LOWER(username));`,
        // Einladungen gelten fuer einen Benutzernamen. Alte offene Einladungen ohne
        // Benutzernamen werden ungueltig (Pruefung in routes/auth.ts).
        `ALTER TABLE circle_invites ADD COLUMN IF NOT EXISTS invitee_username VARCHAR(255);`,
        `ALTER TABLE circle_invites DROP COLUMN IF EXISTS invitee_email;`,
        // Fork, Block D: Farbe der einfachen Ansicht, am Konto der betreuten Person
        // (Kennung aus client/src/lib/viewColors.ts, NULL = Standardfarbe Blau).
        `ALTER TABLE users ADD COLUMN IF NOT EXISTS view_color VARCHAR(20);`,
        // Hitze-Meldung der einfachen Ansicht mit OK fuer diesen Tag weggetippt (Tag als YYYY-MM-DD)
        `ALTER TABLE users ADD COLUMN IF NOT EXISTS heat_dismissed_on VARCHAR(10);`,
        // E47: Blutzucker wie im Papierheft: Tageszeit (morning, noon, evening, late) und
        // vor/nach dem Essen (before, after). Geprueft in middleware/circle.ts (parseGlucoseMeal).
        `ALTER TABLE vitals ADD COLUMN IF NOT EXISTS meal_time VARCHAR(10);`,
        `ALTER TABLE vitals ADD COLUMN IF NOT EXISTS meal_relation VARCHAR(10);`,
        // Fork, Block D: Fotos fuer die einfache Ansicht (ruhig im Wechsel), hochgeladen
        // von Familie und Admin. JPEG als data URL wie die uebrigen Fotos, im Browser
        // verkleinert, Metadaten (Ortsdaten) entfernt (lib/viewPhotos.ts).
        `CREATE TABLE IF NOT EXISTS view_photos (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            data_url TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            created_by UUID REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_view_photos_circle ON view_photos(circle_id, created_at);`,
        // Fork, Block L2: Farbe des Medikaments in der einfachen Ansicht
        // (Kennung aus MEDICATION_COLOR_IDS, server/src/lib/viewColors.ts; NULL = keine Farbe).
        `ALTER TABLE medications ADD COLUMN IF NOT EXISTS view_color VARCHAR(20);`,
        // Fork, E28: Farbe pro Einnahmezeit statt pro Medikament (Dispenser-Fach). Alte Farbe
        // des Medikaments einmalig auf seine Einnahmezeiten uebertragen, dann leeren.
        `ALTER TABLE medication_schedules ADD COLUMN IF NOT EXISTS view_color VARCHAR(20);`,
        `UPDATE medication_schedules s SET view_color = m.view_color
         FROM medications m
         WHERE s.medication_id = m.id AND m.view_color IS NOT NULL AND s.view_color IS NULL;`,
        `UPDATE medications SET view_color = NULL WHERE view_color IS NOT NULL;`,
        // Änderungshistorie des Medikamentenplans (lib/medicationHistory.ts). Ohne Fremdschlüssel
        // auf medications, damit die Einträge nach dem Löschen eines Medikaments bleiben.
        `CREATE TABLE IF NOT EXISTS medication_history (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            medication_id UUID NOT NULL,
            medication_name VARCHAR(255) NOT NULL,
            action VARCHAR(10) NOT NULL CHECK (action IN ('created', 'updated', 'deleted')),
            changes JSONB NOT NULL DEFAULT '[]',
            changed_by UUID REFERENCES users(id) ON DELETE SET NULL,
            changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_medication_history_med ON medication_history(medication_id, changed_at DESC);`,
        // Dosierung zum Zeitpunkt der Änderung, damit gleichnamige Medikamente unterscheidbar sind.
        `ALTER TABLE medication_history ADD COLUMN IF NOT EXISTS medication_dosage VARCHAR(100);`,
        // Fork, Block L4: wer wann abgehakt hat (10 Minuten Rueckgaengig fuer die betreute Person).
        `ALTER TABLE shopping_items ADD COLUMN IF NOT EXISTS checked_by UUID REFERENCES users(id) ON DELETE SET NULL;`,
        `ALTER TABLE shopping_items ADD COLUMN IF NOT EXISTS checked_at TIMESTAMP;`,
        // Fork, Block M (E23): "Spaeter erinnern" verschiebt eine Einnahme (hoechstens zweimal).
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS snoozed_until TIMESTAMP;`,
        `ALTER TABLE medication_intakes ADD COLUMN IF NOT EXISTS snooze_count SMALLINT NOT NULL DEFAULT 0;`,
        // E62: geheimer Aufgaben-Link (JSON) pro Nutzer, z. B. für eine Morgen-Mail über n8n
        `ALTER TABLE users ADD COLUMN IF NOT EXISTS tasks_token VARCHAR(64);`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tasks_token ON users(tasks_token);`,
        // E64 Teambereich: gemeinsames Passwort (bcrypt) und freigegebene Funktionen pro Kreis,
        // offene Teambereiche nur als SHA-256-Hash des Tokens, Eintraege im Tagebuch markiert.
        `CREATE TABLE IF NOT EXISTS team_access (
            circle_id UUID PRIMARY KEY REFERENCES care_circles(id) ON DELETE CASCADE,
            password_hash VARCHAR(100),
            functions TEXT[] NOT NULL DEFAULT '{}',
            failed_attempts SMALLINT NOT NULL DEFAULT 0,
            locked_until TIMESTAMP,
            updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE TABLE IF NOT EXISTS team_access_sessions (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            circle_id UUID NOT NULL REFERENCES care_circles(id) ON DELETE CASCADE,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            expires_at TIMESTAMP NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS team_entry BOOLEAN NOT NULL DEFAULT FALSE;`,
    ];

    for (const migration of migrations) {
        await pool.query(migration);
    }

    logger.info('db.migrations_complete', { count: migrations.length });
};

export default pool;
