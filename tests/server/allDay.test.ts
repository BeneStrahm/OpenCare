import { describe, it, expect } from 'vitest';
import { applyAllDay, isAllDayEvent } from '../../server/src/lib/eventExtras';
import { buildICS } from '../../server/src/routes/calendar';

describe('Ganztägige Termine', () => {
    it('Bereitschaft ist immer ganztägig, Arzttermine nie', () => {
        expect(isAllDayEvent('standby', undefined)).toBe(true);
        expect(isAllDayEvent('doctor', true)).toBe(false);
        expect(isAllDayEvent('other', true)).toBe(true);
        expect(isAllDayEvent('other', 'true')).toBe(false);
    });

    it('setzt 00:00 bis 23:59, ohne Erinnerung und Fahrt', () => {
        const out = applyAllDay({
            category: 'standby', start_time: '2026-11-23T09:00:00', reminder_1hour: true, travel_needed: true,
        });
        expect(out).toMatchObject({
            all_day: true, start_time: '2026-11-23T00:00:00', end_time: '2026-11-23T23:59:00',
            reminder_30min: false, reminder_1hour: false, travel_needed: false,
        });
    });

    it('lässt Termine mit Uhrzeit unverändert', () => {
        const out = applyAllDay({ category: 'other', start_time: '2026-11-23T09:00:00', reminder_1hour: true });
        expect(out).toMatchObject({ all_day: false, start_time: '2026-11-23T09:00:00', reminder_1hour: true });
    });

    it('nimmt beim Ändern fehlende Angaben vom gespeicherten Termin', () => {
        const existing = { category: 'other', all_day: true, start_time: '2026-11-23T00:00:00' };
        expect(applyAllDay({ title: 'Ausflug' }, existing)).toMatchObject({ all_day: true, start_time: '2026-11-23T00:00:00' });
        expect(applyAllDay({ all_day: false }, existing).all_day).toBe(false);
    });

    it('steht im Kalender-Abo als Datum ohne Uhrzeit, Ende am Folgetag', () => {
        const ics = buildICS([{
            id: 'evt-1', circle_id: 'circle-1', title: 'Bereitschaft', description: null, location: null,
            start_time: '2026-11-30T00:00:00', end_time: '2026-11-30T23:59:00', rrule: null, all_day: true,
        }], new Map(), new Date('2026-11-01T00:00:00'), new Date('2026-12-31T23:59:59'));
        expect(ics).toContain('DTSTART;VALUE=DATE:20261130\r\n');
        expect(ics).toContain('DTEND;VALUE=DATE:20261201\r\n');
    });
});
