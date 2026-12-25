import { createHash, randomBytes } from 'crypto';
import { query } from '../db';

/*
 * Teambereich (E64): gemeinsames Passwort des Pflegeteams am Tablet der betreuten Person.
 * - team_access: pro Kreis Passwort (bcrypt) und freigegebene Funktionen, von admin gesetzt,
 *   dazu Fehlversuche und Sperre.
 * - team_access_sessions: offene Teambereiche. Das Token geht nur an das Tablet, gespeichert
 *   wird sein SHA-256-Hash. Jede erlaubte Anfrage verlaengert die Zeit um TEAM_IDLE_MINUTES.
 * Welche Anfragen zu welcher Funktion gehoeren, steht in middleware/circle.ts.
 */

/** Ohne Anfrage schliesst sich der Teambereich nach dieser Zeit (auch am Tablet). */
export const TEAM_IDLE_MINUTES = 5;
/** Nach so vielen falschen Passwoertern hintereinander ... */
export const TEAM_MAX_FAILED_ATTEMPTS = 5;
/** ... ist das Freischalten so lange gesperrt. */
export const TEAM_LOCK_MINUTES = 5;
/** Das gemeinsame Passwort ist eine PIN aus 6 bis 12 Ziffern (Wunsch vom 22. November). */
export const TEAM_PIN_MIN = 6;
export const TEAM_PIN_MAX = 12;
export const TEAM_PIN_PATTERN = new RegExp(`^[0-9]{${TEAM_PIN_MIN},${TEAM_PIN_MAX}}$`);
/** Laengster Name im Pflegetagebuch (journal_entries.author_name ist VARCHAR(100)). */
export const TEAM_AUTHOR_NAME_MAX = 100;

export const hashTeamToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export const newTeamToken = (): string => randomBytes(32).toString('hex');

/**
 * Ist der Teambereich mit diesem Token gerade offen? Nur nachsehen, die Zeit bis zum Schliessen
 * verlaengert sich nicht (das Tablet laedt Termine auch von selbst, ohne Bedienung).
 */
export async function teamSessionOpen(circleId: string, userId: string | undefined, token: unknown): Promise<boolean> {
    if (!userId || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return false;
    const result = await query(
        `SELECT 1 FROM team_access_sessions s
         JOIN team_access a ON a.circle_id = s.circle_id
         WHERE s.token_hash = $1 AND s.circle_id = $2 AND s.user_id = $3
           AND s.expires_at > CURRENT_TIMESTAMP AND a.password_hash IS NOT NULL`,
        [hashTeamToken(token), circleId, userId]
    );
    return result.rows.length > 0;
}

/**
 * Ist der Teambereich mit diesem Token offen und die Funktion freigegeben?
 * Wenn ja, verlaengert sich die Zeit bis zum Schliessen.
 */
export async function teamSessionAllows(
    circleId: string,
    userId: string | undefined,
    token: string,
    fn: string
): Promise<boolean> {
    if (!userId || !/^[0-9a-f]{64}$/.test(token)) return false;
    const result = await query(
        `UPDATE team_access_sessions s
         SET expires_at = CURRENT_TIMESTAMP + make_interval(mins => $5)
         FROM team_access a
         WHERE s.token_hash = $1 AND s.circle_id = $2 AND s.user_id = $3
           AND s.expires_at > CURRENT_TIMESTAMP
           AND a.circle_id = s.circle_id AND a.password_hash IS NOT NULL
           -- Roadmap 21.2: 'consultation' gilt immer (TEAM_ALWAYS_ON_FUNCTIONS in middleware/circle.ts)
           AND ($4 = ANY(a.functions) OR $4 = 'consultation')
         RETURNING s.id`,
        [hashTeamToken(token), circleId, userId, fn, TEAM_IDLE_MINUTES]
    );
    return result.rows.length > 0;
}
