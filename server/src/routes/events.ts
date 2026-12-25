import { Router, Response } from 'express';
import { query } from '../db';
import { authMiddleware } from '../middleware/auth';
import {
    circleMiddleware, CircleRequest, CircleRole, RECIPIENT_UNDO_MS, parseRecipientEvent, recipientEventUndoMsLeft,
} from '../middleware/circle';
import { toNullIfEmpty } from '../lib/normalize';
import {
    STANDBY_CATEGORY, applyAllDay, cleanFlag, cleanGuests, cleanPersonName, cleanTakeAlong, cleanTravelMinutes, isInvalidTravelMinutes,
} from '../lib/eventExtras';
import { teamSessionOpen } from '../lib/teamAccess';
import { broadcastToCircle } from '../lib/broadcaster';
import { langFromRequest, t } from '../lib/i18n';
import logger from '../lib/logger';
import { ensureConsultationForEvent } from '../modules/consultations/eventLink';

const router = Router();

export const EVENT_CATEGORIES = ['visit', 'medical', 'doctor', 'nurse', 'aide', 'standby', 'other'] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];

/** Categories a professional can manage (their own care visits, never medical/other). */
const PROFESSIONAL_CATEGORIES: EventCategory[] = ['visit', 'nurse', 'aide'];

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_WINDOW_DAYS = 92;
const MAX_OCCURRENCES_PER_EVENT = 1000;

// ============================================================
// RRULE: simple subset parser and expander (no external lib)
// Supported: FREQ=DAILY|WEEKLY|MONTHLY;INTERVAL=n;BYDAY=MO,..;UNTIL=YYYYMMDD
// INTERVAL defaults to 1, BYDAY only for WEEKLY, UNTIL is inclusive,
// DTSTART is the event's start_time.
// ============================================================

export interface ParsedRRule {
    freq: 'DAILY' | 'WEEKLY' | 'MONTHLY';
    interval: number;
    /** JS getDay() values (0=Sunday .. 6=Saturday), WEEKLY only */
    byDays: number[] | null;
    /** End of the last allowed day (inclusive), local time */
    until: Date | null;
}

const DAY_CODES: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** Parse the supported RRULE subset. Returns null when the rule is invalid. */
export const parseRRule = (text: unknown): ParsedRRule | null => {
    if (typeof text !== 'string' || !text.trim()) return null;

    let freq: ParsedRRule['freq'] | null = null;
    let interval = 1;
    let byDays: number[] | null = null;
    let until: Date | null = null;
    const seen = new Set<string>();

    for (const part of text.trim().split(';')) {
        if (!part) continue;
        const eq = part.indexOf('=');
        if (eq <= 0) return null;
        const key = part.slice(0, eq).trim().toUpperCase();
        const value = part.slice(eq + 1).trim();
        if (!value || seen.has(key)) return null;
        seen.add(key);

        switch (key) {
            case 'FREQ': {
                const upper = value.toUpperCase();
                if (upper === 'DAILY' || upper === 'WEEKLY' || upper === 'MONTHLY') {
                    freq = upper;
                } else {
                    return null;
                }
                break;
            }
            case 'INTERVAL': {
                if (!/^\d+$/.test(value)) return null;
                interval = parseInt(value, 10);
                if (interval < 1 || interval > 366) return null;
                break;
            }
            case 'BYDAY': {
                const days: number[] = [];
                for (const rawCode of value.toUpperCase().split(',')) {
                    const code = rawCode.trim();
                    if (!(code in DAY_CODES)) return null;
                    const day = DAY_CODES[code];
                    if (!days.includes(day)) days.push(day);
                }
                if (days.length === 0) return null;
                byDays = days;
                break;
            }
            case 'UNTIL': {
                // Deux formes acceptees : la date seule, ecrite par l'app, et la
                // forme complete de la RFC 5545 (20260120T000000Z) qui arrive des
                // agendas importes. L'heure est ignoree : tout le modele de dates
                // de l'app est en heure locale naive, et UNTIL y vaut jusqu'a la
                // fin du jour indique.
                if (!/^\d{8}(T\d{6}Z?)?$/.test(value)) return null;
                const year = Number(value.slice(0, 4));
                const month = Number(value.slice(4, 6));
                const day = Number(value.slice(6, 8));
                const date = new Date(year, month - 1, day, 23, 59, 59, 999);
                // Reject calendar overflow (e.g. 20260230 rolling into March)
                if (date.getMonth() !== month - 1 || date.getDate() !== day) return null;
                until = date;
                break;
            }
            default:
                return null;
        }
    }

    if (!freq) return null;
    if (byDays && freq !== 'WEEKLY') return null;
    return { freq, interval, byDays, until };
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Format a Date as a naive local ISO string, matching db.ts TIMESTAMP parsing. */
export const toLocalISO = (d: Date): string =>
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

const toLocalDate = (d: Date): string =>
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** Add calendar days while keeping the wall-clock time (DST safe). */
const addDays = (d: Date, n: number): Date =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes(), d.getSeconds());

/** Expand a parsed rule into occurrence start dates within [windowStart, windowEnd]. */
const expandRRule = (rule: ParsedRRule, dtstart: Date, windowStart: Date, windowEnd: Date): Date[] => {
    const out: Date[] = [];
    const end = rule.until && rule.until.getTime() < windowEnd.getTime() ? rule.until : windowEnd;
    if (end.getTime() < dtstart.getTime() || end.getTime() < windowStart.getTime()) return out;

    const push = (occ: Date) => {
        if (
            occ.getTime() >= dtstart.getTime() &&
            occ.getTime() >= windowStart.getTime() &&
            occ.getTime() <= end.getTime() &&
            out.length < MAX_OCCURRENCES_PER_EVENT
        ) {
            out.push(occ);
        }
    };

    if (rule.freq === 'DAILY' || (rule.freq === 'WEEKLY' && !rule.byDays)) {
        const stepDays = rule.freq === 'DAILY' ? rule.interval : rule.interval * 7;
        // Jump close to the window instead of iterating from DTSTART
        // (minus one step to be safe around DST boundaries).
        const diff = windowStart.getTime() - dtstart.getTime();
        let k = diff > 0 ? Math.max(0, Math.floor(diff / (stepDays * MS_PER_DAY)) - 1) : 0;
        for (; out.length < MAX_OCCURRENCES_PER_EVENT; k++) {
            const occ = addDays(dtstart, k * stepDays);
            if (occ.getTime() > end.getTime()) break;
            push(occ);
        }
    } else if (rule.freq === 'WEEKLY') {
        // BYDAY present: weeks start on Monday (RFC 5545 default WKST), counted from DTSTART's week.
        const byDays = rule.byDays!;
        const weekZero = addDays(dtstart, -((dtstart.getDay() + 6) % 7));
        const diffWeeks = Math.floor((windowStart.getTime() - weekZero.getTime()) / (7 * MS_PER_DAY));
        let w = diffWeeks > 0 ? Math.max(0, (Math.floor(diffWeeks / rule.interval) - 1) * rule.interval) : 0;
        for (; out.length < MAX_OCCURRENCES_PER_EVENT; w += rule.interval) {
            const weekStart = addDays(weekZero, w * 7);
            if (weekStart.getTime() > end.getTime()) break;
            for (const day of byDays) {
                push(addDays(weekStart, (day + 6) % 7));
            }
        }
    } else {
        // MONTHLY: same day-of-month as DTSTART; months missing that day are skipped.
        const dayOfMonth = dtstart.getDate();
        const monthsDiff =
            (windowStart.getFullYear() - dtstart.getFullYear()) * 12 +
            (windowStart.getMonth() - dtstart.getMonth());
        let m = monthsDiff > 0 ? Math.max(0, (Math.floor(monthsDiff / rule.interval) - 1) * rule.interval) : 0;
        for (; out.length < MAX_OCCURRENCES_PER_EVENT; m += rule.interval) {
            const monthFirst = new Date(dtstart.getFullYear(), dtstart.getMonth() + m, 1);
            if (monthFirst.getTime() > end.getTime()) break;
            const occ = new Date(
                dtstart.getFullYear(), dtstart.getMonth() + m, dayOfMonth,
                dtstart.getHours(), dtstart.getMinutes(), dtstart.getSeconds()
            );
            if (occ.getDate() !== dayOfMonth) continue;
            push(occ);
        }
    }

    out.sort((a, b) => a.getTime() - b.getTime());
    return out;
};

/**
 * Exception sur une occurrence precise d'un evenement recurrent, reperee par
 * sa date d'origine (YYYY-MM-DD local) : soit on la saute, soit on la deplace.
 * Stockees dans events.exceptions (JSONB) : aucune requete n'a besoin de
 * changer, la colonne suit l'evenement partout ou il est deja lu.
 */
export type EventException =
    | { date: string; action: 'skip' }
    | { date: string; action: 'move'; start_time: string; end_time: string | null };

/** Un deplacement reste dans cette fenetre autour de l'occurrence d'origine. */
export const MOVE_MAX_DAYS = 7;
const MAX_EXCEPTIONS_PER_EVENT = 200;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Ne garde que les exceptions bien formees : jamais de confiance au stockage ni au client. */
export const parseExceptions = (raw: unknown): EventException[] => {
    if (!Array.isArray(raw)) return [];
    const out: EventException[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const date = typeof row.date === 'string' ? row.date : '';
        if (!DATE_RE.test(date) || seen.has(date)) continue;
        if (row.action === 'skip') {
            seen.add(date);
            out.push({ date, action: 'skip' });
        } else if (row.action === 'move' && typeof row.start_time === 'string' && !Number.isNaN(new Date(row.start_time).getTime())) {
            seen.add(date);
            out.push({
                date,
                action: 'move',
                start_time: row.start_time,
                end_time: typeof row.end_time === 'string' && !Number.isNaN(new Date(row.end_time).getTime()) ? row.end_time : null,
            });
        }
        if (out.length >= MAX_EXCEPTIONS_PER_EVENT) break;
    }
    return out;
};

export interface EventOccurrence {
    start: Date;
    end: Date | null;
    /** Local YYYY-MM-DD of the occurrence, the date it was originally due: its identity */
    occurrenceDate: string;
    isRecurring: boolean;
    /** True when an exception moved this occurrence away from its original slot */
    moved?: boolean;
}

/**
 * Expand an event row into its occurrences within [windowStart, windowEnd].
 * Non-recurring events yield at most one occurrence (when they overlap the window);
 * recurring events are expanded with the parent's duration applied to each occurrence.
 */
export const expandEventOccurrences = (
    event: { start_time: string; end_time: string | null; rrule: string | null; exceptions?: unknown },
    windowStart: Date,
    windowEnd: Date
): EventOccurrence[] => {
    const start = new Date(event.start_time);
    if (Number.isNaN(start.getTime())) return [];

    const parsedEnd = event.end_time ? new Date(event.end_time) : null;
    const durationMs = parsedEnd && !Number.isNaN(parsedEnd.getTime())
        ? Math.max(0, parsedEnd.getTime() - start.getTime())
        : null;

    const rule = event.rrule ? parseRRule(event.rrule) : null;

    if (!rule) {
        const eventEnd = durationMs !== null ? new Date(start.getTime() + durationMs) : start;
        if (eventEnd.getTime() < windowStart.getTime() || start.getTime() > windowEnd.getTime()) return [];
        return [{
            start,
            end: durationMs !== null ? eventEnd : null,
            occurrenceDate: toLocalDate(start),
            isRecurring: false,
        }];
    }

    const exceptions = parseExceptions(event.exceptions);
    if (exceptions.length === 0) {
        return expandRRule(rule, start, windowStart, windowEnd).map((occ) => ({
            start: occ,
            end: durationMs !== null ? new Date(occ.getTime() + durationMs) : null,
            occurrenceDate: toLocalDate(occ),
            isRecurring: true,
        }));
    }

    // Une occurrence deplacee peut entrer dans la fenetre ou en sortir : on
    // elargit l'expansion du deplacement maximal autorise, puis on refiltre.
    const pad = MOVE_MAX_DAYS * MS_PER_DAY;
    const byDate = new Map(exceptions.map((e) => [e.date, e]));
    const out: EventOccurrence[] = [];

    for (const occ of expandRRule(rule, start, new Date(windowStart.getTime() - pad), new Date(windowEnd.getTime() + pad))) {
        const occurrenceDate = toLocalDate(occ);
        const exception = byDate.get(occurrenceDate);
        if (exception?.action === 'skip') continue;

        let occStart = occ;
        let occEnd = durationMs !== null ? new Date(occ.getTime() + durationMs) : null;
        if (exception?.action === 'move') {
            occStart = new Date(exception.start_time);
            occEnd = exception.end_time
                ? new Date(exception.end_time)
                : (durationMs !== null ? new Date(occStart.getTime() + durationMs) : null);
        }

        if (occStart.getTime() > windowEnd.getTime()) continue;
        if ((occEnd ?? occStart).getTime() < windowStart.getTime()) continue;

        out.push({
            start: occStart,
            end: occEnd,
            occurrenceDate,
            isRecurring: true,
            moved: exception?.action === 'move',
        });
    }

    out.sort((a, b) => a.start.getTime() - b.start.getTime());
    return out;
};

// ============================================================
// Route helpers
// ============================================================

const canWriteCategory = (role: CircleRole | undefined, category: EventCategory): boolean => {
    if (role === 'admin' || role === 'family') return true;
    if (role === 'professional') return PROFESSIONAL_CATEGORIES.includes(category);
    // E60: die betreute Person waehlt jede Terminart (Felder begrenzt durch parseRecipientEvent).
    // Bereitschaft tragen nur admin und family ein.
    if (role === 'recipient') return category !== STANDBY_CATEGORY;
    return false;
};

/** Bereitschaft sieht die betreute Person nur bei offenem Teambereich, alle anderen immer. */
const withoutHiddenStandby = async <T extends { category: string }>(req: CircleRequest, events: T[]): Promise<T[]> => {
    if (req.circleRole !== 'recipient' || !events.some((e) => e.category === STANDBY_CATEGORY)) return events;
    if (await teamSessionOpen(req.circleId!, req.userId, req.headers['x-team-token'])) return events;
    return events.filter((e) => e.category !== STANDBY_CATEGORY);
};

/** Professionals may only touch their own visit/nurse/aide events. */
const canManageExisting = (req: CircleRequest, event: { created_by: string | null; category: EventCategory }): boolean => {
    if (req.circleRole === 'admin' || req.circleRole === 'family') return true;
    if (req.circleRole === 'professional') {
        return event.created_by === req.userId && PROFESSIONAL_CATEGORIES.includes(event.category);
    }
    return false;
};

const parseDateParam = (value: unknown, endOfDay: boolean): Date | null => {
    if (typeof value !== 'string' || !value.trim()) return null;
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const [year, month, day] = trimmed.split('-').map(Number);
        const date = endOfDay
            ? new Date(year, month - 1, day, 23, 59, 59)
            : new Date(year, month - 1, day, 0, 0, 0);
        return date.getMonth() === month - 1 && date.getDate() === day ? date : null;
    }
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? null : date;
};

const fetchWindowEvents = async (circleId: string, windowStart: Date, windowEnd: Date) => {
    const result = await query(
        // E59: Verknuepfung Termin -> Arztgespraech (Taste "Zum Arztgespraech").
        `SELECT events.*,
                (SELECT c.id FROM consultations c WHERE c.event_id = events.id ORDER BY c.created_at LIMIT 1) AS consultation_id
         FROM events
         WHERE circle_id = $1
           AND start_time <= $3
           AND (rrule IS NOT NULL OR COALESCE(end_time, start_time) >= $2)
         ORDER BY start_time`,
        [circleId, toLocalISO(windowStart), toLocalISO(windowEnd)]
    );
    return result.rows;
};

const expandAndSerialize = (events: any[], windowStart: Date, windowEnd: Date) => {
    const occurrences: any[] = [];
    for (const event of events) {
        for (const occ of expandEventOccurrences(event, windowStart, windowEnd)) {
            occurrences.push({
                ...event,
                member_ids: Array.isArray(event.member_ids) ? event.member_ids : [],
                guests: Array.isArray(event.guests) ? event.guests : [],
                start_time: toLocalISO(occ.start),
                end_time: occ.end ? toLocalISO(occ.end) : null,
                occurrence_date: occ.occurrenceDate,
                // Beginn der Serie: Beim Bearbeiten eines mehrtägigen Eintrags zählt der erste Tag.
                series_start: event.start_time,
                is_recurring: occ.isRecurring,
                // Une exception a deplace cette occurrence hors de son creneau habituel.
                moved: occ.moved === true,
            });
        }
    }
    occurrences.sort((a, b) => a.start_time.localeCompare(b.start_time));
    return occurrences;
};

const enrichWithMembers = async (circleId: string, occurrences: any[]) => {
    if (occurrences.length === 0) return occurrences;
    const membersResult = await query(
        `SELECT m.id, m.role, m.color, u.name
         FROM circle_members m
         JOIN users u ON u.id = m.user_id
         WHERE m.circle_id = $1`,
        [circleId]
    );
    const membersById = new Map(membersResult.rows.map((m: any) => [m.id, m]));
    return occurrences.map((occ) => ({
        ...occ,
        members_data: (occ.member_ids as string[]).map((id) => membersById.get(id)).filter(Boolean),
    }));
};

const ensureMembersBelongToCircle = async (memberIds: string[], circleId: string): Promise<boolean> => {
    if (memberIds.length === 0) return true;
    const result = await query(
        'SELECT COUNT(*)::int AS count FROM circle_members WHERE circle_id = $1 AND id = ANY($2::uuid[])',
        [circleId, memberIds]
    );
    return result.rows[0].count === memberIds.length;
};

const cleanMemberIds = (value: unknown): string[] =>
    Array.isArray(value)
        ? [...new Set(value.filter((id: unknown): id is string => typeof id === 'string' && id.trim() !== ''))]
        : [];

// ============================================================
// Routes (all circle scoped via the X-Circle-Id header)
// ============================================================

router.use(authMiddleware, circleMiddleware);

// Events of the circle between from and to (defaults: current month), recurrences expanded
router.get('/', async (req: CircleRequest, res: Response) => {
    try {
        const now = new Date();
        let from = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);
        let to = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);

        if (req.query.from !== undefined) {
            const parsed = parseDateParam(req.query.from, false);
            if (!parsed) return res.status(400).json({ success: false, error: 'Invalid from date' });
            from = parsed;
        }
        if (req.query.to !== undefined) {
            const parsed = parseDateParam(req.query.to, true);
            if (!parsed) return res.status(400).json({ success: false, error: 'Invalid to date' });
            to = parsed;
        }

        if (to.getTime() < from.getTime()) {
            return res.status(400).json({ success: false, error: 'to must be after from' });
        }
        if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * MS_PER_DAY) {
            return res.status(400).json({ success: false, error: `Window too large (max ${MAX_WINDOW_DAYS} days)` });
        }

        const events = await withoutHiddenStandby(req, await fetchWindowEvents(req.circleId!, from, to));
        const occurrences = await enrichWithMembers(req.circleId!, expandAndSerialize(events, from, to));
        res.json({ success: true, data: occurrences });
    } catch (error) {
        console.error('Get events error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Next 10 occurrences from now over 30 days
router.get('/upcoming', async (req: CircleRequest, res: Response) => {
    try {
        const from = new Date();
        const to = new Date(from.getTime() + 30 * MS_PER_DAY);

        const events = await withoutHiddenStandby(req, await fetchWindowEvents(req.circleId!, from, to));
        const occurrences = expandAndSerialize(events, from, to).slice(0, 10);
        const enriched = await enrichWithMembers(req.circleId!, occurrences);
        res.json({ success: true, data: enriched });
    } catch (error) {
        console.error('Get upcoming events error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// E60: Vorschlaege fuer Begleitung, Fahrt und Arzt (Autovervollstaendigen): Mitglieder,
// Kontakte und fruehere Gaeste und Fahrer dieses Kreises. Freunde (neighbor) legen keine
// solchen Termine an und bekommen nichts.
router.get('/people', async (req: CircleRequest, res: Response) => {
    try {
        if (req.circleRole === 'neighbor') return res.status(403).json({ success: false, error: 'Insufficient role' });
        const members = await query(
            `SELECT m.id, u.name FROM circle_members m JOIN users u ON u.id = m.user_id
             WHERE m.circle_id = $1 AND m.role <> 'recipient' ORDER BY u.name`,
            [req.circleId]
        );
        const contacts = await query(
            `SELECT name, category, organization, address FROM contacts WHERE circle_id = $1 ORDER BY name`,
            [req.circleId]
        );
        const earlier = await query(
            `SELECT DISTINCT name FROM (
                SELECT jsonb_array_elements_text(guests) AS name FROM events WHERE circle_id = $1
                UNION SELECT driver_to FROM events WHERE circle_id = $1
                UNION SELECT driver_back FROM events WHERE circle_id = $1
             ) n WHERE name IS NOT NULL AND name <> '' ORDER BY name LIMIT 200`,
            [req.circleId]
        );
        const seen = new Set<string>();
        const people: Array<{ name: string; member_id: string | null; kind: 'member' | 'contact' | 'guest' }> = [];
        const add = (name: unknown, kind: 'member' | 'contact' | 'guest', memberId: string | null = null) => {
            const clean = cleanPersonName(name);
            if (!clean) return;
            // "SabineMuster" (Gast, frei getippt) und "Sabine Muster" (Mitglied) sind dieselbe Person.
            const key = clean.toLocaleLowerCase('de').replace(/\s+/g, '');
            if (seen.has(key)) return;
            seen.add(key);
            people.push({ name: clean, member_id: memberId, kind });
        };
        for (const m of members.rows) add(m.name, 'member', m.id);
        for (const c of contacts.rows) if (c.category !== 'doctor') add(c.name, 'contact');
        for (const g of earlier.rows) add(g.name, 'guest');
        const doctors = contacts.rows
            .filter((c: { category: string }) => c.category === 'doctor')
            .map((c: { name: string; organization: string | null; address: string | null }) => ({
                name: c.name,
                organization: c.organization || null,
                // E60: Ort des Termins aus dem Kontakt (Praxis, sonst Adresse)
                location: c.organization || c.address || null,
            }));
        res.json({ success: true, data: { people, doctors } });
    } catch (error) {
        console.error('Event people error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/** Alter eines Termins in ms, in der Datenbank berechnet (wie bei den Messwerten). */
const CREATED_AGE_MS_SQL = 'EXTRACT(EPOCH FROM (LOCALTIMESTAMP - created_at)) * 1000';

// Block L3: eigene neue Termine, die noch rueckgaengig gemacht werden koennen
// (fuer die einfache Ansicht der betreuten Person; zeigt nur eigene Termine).
router.get('/mine/undoable', async (req: CircleRequest, res: Response) => {
    try {
        const { rows } = await query(
            `SELECT id, title, start_time, created_by, rrule, ${CREATED_AGE_MS_SQL} AS created_age_ms
             FROM events
             WHERE circle_id = $1 AND created_by = $2
               AND created_at > LOCALTIMESTAMP - ($3 || ' milliseconds')::interval
             ORDER BY created_at DESC`,
            [req.circleId, req.userId, String(RECIPIENT_UNDO_MS)]
        );
        const data = rows
            .map((row) => ({
                id: row.id as string,
                title: row.title as string,
                start_time: row.start_time instanceof Date ? toLocalISO(row.start_time) : row.start_time,
                undo_ms_left: recipientEventUndoMsLeft(row, req.userId),
            }))
            .filter((row) => row.undo_ms_left > 0);
        res.json({ success: true, data });
    } catch (error) {
        console.error('List undoable events error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * Roadmap 21.4: Termin mit Art "Arzt" bekommt ein Arztgespraech (modules/consultations/eventLink.ts).
 * Klappt das nicht, bleibt der Termin trotzdem gespeichert; das Gespraech laesst sich dann im
 * Arztgespraech anlegen.
 */
const linkConsultation = async (req: CircleRequest, eventId: string) => {
    try {
        await ensureConsultationForEvent(req.circleId!, eventId, req.headers['accept-language'], req.userId);
    } catch (error) {
        logger.warn('events.consultation_link_failed', { error: error instanceof Error ? error.message : String(error) });
    }
};

// Create an event
router.post('/', async (req: CircleRequest, res: Response) => {
    try {
        // Block L3, E60: die betreute Person gibt nur die Felder ihres Formulars an (middleware/circle.ts).
        // Erinnerung immer 1 Stunde vorher, keine Serie, keine Notiz.
        if (req.circleRole === 'recipient') {
            const input = parseRecipientEvent(req.body);
            if (!input) {
                return res.status(400).json({ success: false, error: 'Invalid event' });
            }
            req.body = {
                title: input.title, start_time: input.start_time, category: input.category, location: input.location,
                companion_needed: input.companion_needed, member_ids: input.member_ids, guests: input.guests,
                travel_needed: input.travel_needed, driver_to: input.driver, driver_back: input.driver,
                take_along: input.take_along, reminder_1hour: true, reminder_30min: false,
            };
        }

        const {
            title, description, category, start_time, end_time,
            location, rrule, member_ids, reminder_30min, reminder_1hour, notes,
            guests, travel_to_minutes, travel_back_minutes, driver_to, driver_back,
            take_along, companion_needed, travel_needed, all_day,
        } = applyAllDay(req.body ?? {});

        const cleanedTitle = typeof title === 'string' ? title.trim() : '';
        if (!cleanedTitle) {
            return res.status(400).json({ success: false, error: 'Title is required' });
        }
        if (isInvalidTravelMinutes(travel_to_minutes) || isInvalidTravelMinutes(travel_back_minutes)) {
            return res.status(400).json({ success: false, error: 'Invalid travel time' });
        }

        if (!EVENT_CATEGORIES.includes(category)) {
            return res.status(400).json({ success: false, error: 'Invalid category' });
        }
        if (!canWriteCategory(req.circleRole, category)) {
            return res.status(403).json({ success: false, error: 'Insufficient role for this category' });
        }

        const startTime = toNullIfEmpty(start_time);
        if (!startTime || typeof startTime !== 'string' || Number.isNaN(new Date(startTime).getTime())) {
            return res.status(400).json({ success: false, error: 'Valid start_time is required' });
        }

        const endTime = toNullIfEmpty(end_time);
        if (endTime !== null) {
            if (typeof endTime !== 'string' || Number.isNaN(new Date(endTime).getTime())) {
                return res.status(400).json({ success: false, error: 'Invalid end_time' });
            }
            if (new Date(endTime).getTime() < new Date(startTime).getTime()) {
                return res.status(400).json({ success: false, error: 'end_time must be after start_time' });
            }
        }

        const cleanedRRule = toNullIfEmpty(rrule);
        if (cleanedRRule !== null && !parseRRule(cleanedRRule)) {
            return res.status(400).json({ success: false, error: 'Invalid rrule' });
        }

        const memberIds = cleanMemberIds(member_ids);
        if (!(await ensureMembersBelongToCircle(memberIds, req.circleId!))) {
            return res.status(400).json({ success: false, error: 'Member not found in this circle' });
        }

        const result = await query(
            `INSERT INTO events (circle_id, title, description, category, start_time, end_time,
                                 location, rrule, member_ids, reminder_30min, reminder_1hour, notes, created_by,
                                 guests, travel_to_minutes, travel_back_minutes, driver_to, driver_back,
                                 take_along, companion_needed, travel_needed, all_day)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13,
                     $14::jsonb, $15, $16, $17, $18, $19, $20, $21, $22)
             RETURNING *`,
            [
                req.circleId,
                cleanedTitle,
                toNullIfEmpty(description),
                category,
                startTime,
                endTime,
                toNullIfEmpty(location),
                typeof cleanedRRule === 'string' ? cleanedRRule.trim() : null,
                JSON.stringify(memberIds),
                Boolean(reminder_30min),
                // Fork: ohne Angabe erinnert ein neuer Termin 1 Stunde vorher.
                reminder_1hour === undefined ? true : Boolean(reminder_1hour),
                toNullIfEmpty(notes),
                req.userId,
                JSON.stringify(cleanGuests(guests)),
                cleanTravelMinutes(travel_to_minutes),
                cleanTravelMinutes(travel_back_minutes),
                // Fahrer nur, wenn es die Fahrt auch gibt (Fahrzeit oder E60: Kaestchen "Fahrt noetig").
                cleanTravelMinutes(travel_to_minutes) === null && travel_needed !== true ? null : cleanPersonName(driver_to),
                cleanTravelMinutes(travel_back_minutes) === null && travel_needed !== true ? null : cleanPersonName(driver_back),
                cleanTakeAlong(take_along),
                cleanFlag(companion_needed),
                cleanFlag(travel_needed),
                all_day,
            ]
        );

        await broadcastToCircle(req.circleId!, { type: 'update', entity: 'events', action: 'created' });
        if (result.rows[0]?.category === 'doctor') await linkConsultation(req, result.rows[0].id);
        res.json({ success: true, data: result.rows[0] });
    } catch (error) {
        console.error('Create event error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Update an event
router.put('/:id', async (req: CircleRequest, res: Response) => {
    try {
        const existingResult = await query(
            'SELECT * FROM events WHERE id = $1 AND circle_id = $2',
            [req.params.id, req.circleId]
        );
        const existing = existingResult.rows[0];
        if (!existing) {
            return res.status(404).json({ success: false, error: 'Event not found' });
        }
        if (!canManageExisting(req, existing)) {
            return res.status(403).json({ success: false, error: 'Insufficient role' });
        }

        const {
            title, description, category, start_time, end_time,
            location, rrule, member_ids, reminder_30min, reminder_1hour, notes,
            guests, travel_to_minutes, travel_back_minutes, driver_to, driver_back,
            take_along, companion_needed, travel_needed, all_day,
        } = applyAllDay(req.body ?? {}, existing);

        if (isInvalidTravelMinutes(travel_to_minutes) || isInvalidTravelMinutes(travel_back_minutes)) {
            return res.status(400).json({ success: false, error: 'Invalid travel time' });
        }

        const updates: string[] = [];
        const values: unknown[] = [];
        const pushUpdate = (field: string, value: unknown, cast = '') => {
            values.push(value);
            updates.push(`${field} = $${values.length}${cast}`);
        };

        if (title !== undefined) {
            const cleanedTitle = typeof title === 'string' ? title.trim() : '';
            if (!cleanedTitle) {
                return res.status(400).json({ success: false, error: 'Title cannot be empty' });
            }
            pushUpdate('title', cleanedTitle);
        }

        if (category !== undefined) {
            if (!EVENT_CATEGORIES.includes(category)) {
                return res.status(400).json({ success: false, error: 'Invalid category' });
            }
            if (!canWriteCategory(req.circleRole, category)) {
                return res.status(403).json({ success: false, error: 'Insufficient role for this category' });
            }
            pushUpdate('category', category);
        }

        let effectiveStart: string = existing.start_time;
        if (start_time !== undefined) {
            const startTime = toNullIfEmpty(start_time);
            if (!startTime || typeof startTime !== 'string' || Number.isNaN(new Date(startTime).getTime())) {
                return res.status(400).json({ success: false, error: 'Valid start_time is required' });
            }
            effectiveStart = startTime;
            pushUpdate('start_time', startTime);
        }

        let effectiveEnd: string | null = existing.end_time;
        if (end_time !== undefined) {
            const endTime = toNullIfEmpty(end_time);
            if (endTime !== null && (typeof endTime !== 'string' || Number.isNaN(new Date(endTime).getTime()))) {
                return res.status(400).json({ success: false, error: 'Invalid end_time' });
            }
            effectiveEnd = endTime as string | null;
            pushUpdate('end_time', effectiveEnd);
        }
        if (effectiveEnd !== null && new Date(effectiveEnd).getTime() < new Date(effectiveStart).getTime()) {
            return res.status(400).json({ success: false, error: 'end_time must be after start_time' });
        }

        if (all_day !== existing.all_day) pushUpdate('all_day', all_day);
        if (description !== undefined) pushUpdate('description', toNullIfEmpty(description));
        if (location !== undefined) pushUpdate('location', toNullIfEmpty(location));
        if (notes !== undefined) pushUpdate('notes', toNullIfEmpty(notes));

        if (rrule !== undefined) {
            const cleanedRRule = toNullIfEmpty(rrule);
            if (cleanedRRule !== null && !parseRRule(cleanedRRule)) {
                return res.status(400).json({ success: false, error: 'Invalid rrule' });
            }
            pushUpdate('rrule', typeof cleanedRRule === 'string' ? cleanedRRule.trim() : null);
        }

        if (member_ids !== undefined) {
            const memberIds = cleanMemberIds(member_ids);
            if (!(await ensureMembersBelongToCircle(memberIds, req.circleId!))) {
                return res.status(400).json({ success: false, error: 'Member not found in this circle' });
            }
            pushUpdate('member_ids', JSON.stringify(memberIds), '::jsonb');
        }

        if (reminder_30min !== undefined) pushUpdate('reminder_30min', Boolean(reminder_30min));
        if (reminder_1hour !== undefined) pushUpdate('reminder_1hour', Boolean(reminder_1hour));

        if (guests !== undefined) pushUpdate('guests', JSON.stringify(cleanGuests(guests)), '::jsonb');
        if (take_along !== undefined) pushUpdate('take_along', cleanTakeAlong(take_along));
        if (companion_needed !== undefined) pushUpdate('companion_needed', cleanFlag(companion_needed));
        if (travel_needed !== undefined) pushUpdate('travel_needed', cleanFlag(travel_needed));
        // Fahrt und Fahrer gehören zusammen: ohne Fahrt wird auch der Fahrer gelöscht.
        // E60: Mit Kästchen "Fahrt nötig" bleibt der Fahrer auch ohne Fahrzeit (Tablet trägt keine Zeiten ein).
        const travelFlag = travel_needed !== undefined ? cleanFlag(travel_needed) : existing.travel_needed;
        const keepDriver = (minutes: number | null) => minutes !== null || travelFlag === true;
        if (travel_to_minutes !== undefined) {
            const minutes = cleanTravelMinutes(travel_to_minutes);
            pushUpdate('travel_to_minutes', minutes);
            if (!keepDriver(minutes)) pushUpdate('driver_to', null);
            else if (driver_to !== undefined) pushUpdate('driver_to', cleanPersonName(driver_to));
        } else if (driver_to !== undefined) {
            pushUpdate('driver_to', keepDriver(existing.travel_to_minutes) ? cleanPersonName(driver_to) : null);
        }
        if (travel_back_minutes !== undefined) {
            const minutes = cleanTravelMinutes(travel_back_minutes);
            pushUpdate('travel_back_minutes', minutes);
            if (!keepDriver(minutes)) pushUpdate('driver_back', null);
            else if (driver_back !== undefined) pushUpdate('driver_back', cleanPersonName(driver_back));
        } else if (driver_back !== undefined) {
            pushUpdate('driver_back', keepDriver(existing.travel_back_minutes) ? cleanPersonName(driver_back) : null);
        }

        if (updates.length === 0) {
            return res.status(400).json({ success: false, error: 'No fields to update' });
        }

        const result = await query(
            `UPDATE events SET ${updates.join(', ')}
             WHERE id = $${values.length + 1} AND circle_id = $${values.length + 2}
             RETURNING *`,
            [...values, req.params.id, req.circleId]
        );

        await broadcastToCircle(req.circleId!, { type: 'update', entity: 'events', action: 'updated' });
        // Roadmap 21.4: Art nachtraeglich auf "Arzt" geaendert: Gespraech anlegen.
        if (result.rows[0]?.category === 'doctor' && existing.category !== 'doctor') await linkConsultation(req, result.rows[0].id);
        res.json({ success: true, data: result.rows[0] });
    } catch (error) {
        console.error('Update event error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Delete an event
router.delete('/:id', async (req: CircleRequest, res: Response) => {
    try {
        const existingResult = await query(
            `SELECT id, created_by, category, rrule, ${CREATED_AGE_MS_SQL} AS created_age_ms
             FROM events WHERE id = $1 AND circle_id = $2`,
            [req.params.id, req.circleId]
        );
        const existing = existingResult.rows[0];
        if (!existing) {
            return res.status(404).json({ success: false, error: 'Event not found' });
        }
        // Block L3: die betreute Person nur den eigenen neuen Termin, nur RECIPIENT_UNDO_MINUTES lang.
        if (req.circleRole === 'recipient') {
            if (recipientEventUndoMsLeft(existing, req.userId) <= 0) {
                return res.status(403).json({ success: false, error: 'UNDO_EXPIRED' });
            }
        } else if (!canManageExisting(req, existing)) {
            return res.status(403).json({ success: false, error: 'Insufficient role' });
        }

        // Roadmap 21.3: Rueckgaengig der betreuten Person nimmt auch das Arztgespraech zurueck, das mit
        // dem Termin entstanden ist ("Arzttermin eintragen"). Mit Aufnahme bleibt das Gespraech (dann
        // nur ohne Termin), damit keine Aufnahme verloren geht. Vor dem Termin loeschen, sonst ist
        // event_id schon leer (ON DELETE SET NULL).
        let consultationsDeleted = 0;
        if (req.circleRole === 'recipient') {
            const removed = await query(
                `DELETE FROM consultations c
                 WHERE c.event_id = $1 AND c.circle_id = $2
                   AND NOT EXISTS (SELECT 1 FROM consultation_recordings r WHERE r.consultation_id = c.id)
                 RETURNING c.id`,
                [req.params.id, req.circleId]
            );
            consultationsDeleted = removed.rows.length;
        }
        await query('DELETE FROM events WHERE id = $1 AND circle_id = $2', [req.params.id, req.circleId]);
        await broadcastToCircle(req.circleId!, { type: 'update', entity: 'events', action: 'deleted' });
        if (consultationsDeleted > 0) {
            await broadcastToCircle(req.circleId!, { type: 'update', entity: 'consultations', action: 'deleted' });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('Delete event error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ============================================================
// Occurrences d'un evenement recurrent
// ============================================================

/** Recharge l'evenement et verifie que l'appelant peut le modifier. */
const loadEditableEvent = async (req: CircleRequest) => {
    const result = await query('SELECT * FROM events WHERE id = $1 AND circle_id = $2', [req.params.id, req.circleId]);
    const event = result.rows[0];
    if (!event) return { error: 404 as const };
    if (!canManageExisting(req, event)) return { error: 403 as const };
    if (!event.rrule) return { error: 400 as const };
    return { event };
};

/** L'occurrence existe-t-elle vraiment a cette date, exceptions mises de cote ? */
const occursOnDate = (event: Record<string, unknown>, date: string): boolean => {
    const dayStart = new Date(`${date}T00:00:00`);
    if (Number.isNaN(dayStart.getTime())) return false;
    const dayEnd = new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate(), 23, 59, 59);
    return expandEventOccurrences(
        { ...(event as any), exceptions: [] },
        dayStart,
        dayEnd
    ).some((occ) => occ.occurrenceDate === date);
};

const writeExceptions = async (req: CircleRequest, exceptions: EventException[]) => {
    const result = await query(
        'UPDATE events SET exceptions = $1::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND circle_id = $3 RETURNING *',
        [JSON.stringify(exceptions), req.params.id, req.circleId]
    );
    await broadcastToCircle(req.circleId!, { type: 'update', entity: 'events', action: 'updated' });
    return result.rows[0];
};

// PUT /api/events/:id/occurrences/:date : skip or move a single occurrence of a
// recurring event, without touching the series. :date is the occurrence's
// original local day (YYYY-MM-DD), which is its identity.
router.put('/:id/occurrences/:date', async (req: CircleRequest, res: Response) => {
    const lang = langFromRequest(req);
    try {
        const date = String(req.params.date);
        const loaded = await loadEditableEvent(req);
        if (loaded.error === 404) return res.status(404).json({ success: false, error: 'Event not found' });
        if (loaded.error === 403) return res.status(403).json({ success: false, error: 'Insufficient role' });
        if (loaded.error === 400) return res.status(400).json({ success: false, error: t(lang, 'events.not_recurring') });
        const event = loaded.event!;

        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !occursOnDate(event, date)) {
            return res.status(400).json({ success: false, error: t(lang, 'events.no_occurrence') });
        }

        const action = req.body?.action;
        let exception: EventException;

        if (action === 'skip') {
            exception = { date, action: 'skip' };
        } else if (action === 'move') {
            const start = toNullIfEmpty(req.body?.start_time);
            const startDate = start ? new Date(start) : null;
            if (!startDate || Number.isNaN(startDate.getTime())) {
                return res.status(400).json({ success: false, error: 'Valid start_time is required' });
            }
            const origin = new Date(`${date}T00:00:00`);
            const delta = Math.abs(startDate.getTime() - origin.getTime());
            if (delta > (MOVE_MAX_DAYS + 1) * 24 * 60 * 60 * 1000) {
                return res.status(400).json({ success: false, error: t(lang, 'events.move_too_far', { days: String(MOVE_MAX_DAYS) }) });
            }
            const end = toNullIfEmpty(req.body?.end_time);
            if (end) {
                const endDate = new Date(end);
                if (Number.isNaN(endDate.getTime())) {
                    return res.status(400).json({ success: false, error: 'Invalid end_time' });
                }
                if (endDate.getTime() <= startDate.getTime()) {
                    return res.status(400).json({ success: false, error: 'end_time must be after start_time' });
                }
            }
            exception = { date, action: 'move', start_time: toLocalISO(startDate), end_time: end ? toLocalISO(new Date(end)) : null };
        } else {
            return res.status(400).json({ success: false, error: 'action must be skip or move' });
        }

        const exceptions = parseExceptions(event.exceptions).filter((e) => e.date !== date);
        exceptions.push(exception);
        exceptions.sort((a, b) => a.date.localeCompare(b.date));
        res.json({ success: true, data: await writeExceptions(req, exceptions) });
    } catch (error) {
        console.error('Update event occurrence error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// DELETE /api/events/:id/occurrences/:date : put the occurrence back where the
// series says it should be.
router.delete('/:id/occurrences/:date', async (req: CircleRequest, res: Response) => {
    try {
        const date = String(req.params.date);
        const loaded = await loadEditableEvent(req);
        if (loaded.error === 404) return res.status(404).json({ success: false, error: 'Event not found' });
        if (loaded.error === 403) return res.status(403).json({ success: false, error: 'Insufficient role' });
        if (loaded.error === 400) return res.status(400).json({ success: false, error: 'Event is not recurring' });

        const exceptions = parseExceptions(loaded.event!.exceptions);
        const next = exceptions.filter((e) => e.date !== date);
        if (next.length === exceptions.length) {
            return res.status(404).json({ success: false, error: 'No exception on that occurrence' });
        }
        res.json({ success: true, data: await writeExceptions(req, next) });
    } catch (error) {
        console.error('Delete event occurrence exception error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

export default router;
