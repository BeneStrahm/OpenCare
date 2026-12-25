import { describe, it, expect } from 'vitest';
import { findConflicts, isAllDayForm, visibleFields } from '../../client/src/lib/calendarForm';

const form = {
    category: 'other', allDay: false, location: '', takeAlong: '',
    travelNeeded: false, travelTo: null, travelBack: null,
};

describe('Angaben je Kategorie', () => {
    it('blendet bei Besuch und Bereitschaft Ort, Mitnehmen und Fahrt aus', () => {
        for (const category of ['visit', 'nurse', 'aide', 'standby']) {
            expect(visibleFields({ ...form, category })).toEqual({ location: false, takeAlong: false, travel: false });
        }
        expect(visibleFields({ ...form, category: 'doctor' })).toEqual({ location: true, takeAlong: true, travel: true });
    });

    it('zeigt Ausgefülltes auch dann, wenn die Kategorie es nicht braucht', () => {
        const fields = visibleFields({ ...form, category: 'visit', location: 'Café', travelNeeded: true });
        expect(fields).toEqual({ location: true, takeAlong: false, travel: true });
    });

    it('Ganztägig: ohne Fahrt, bei Arzt nicht möglich', () => {
        expect(visibleFields({ ...form, allDay: true }).travel).toBe(false);
        expect(isAllDayForm('doctor', true)).toBe(false);
        expect(isAllDayForm('standby', false)).toBe(true);
    });

    it('ganztägige Einträge lösen keine Warnung aus', () => {
        const candidate = { start_time: '2026-11-23T09:00:00', end_time: null };
        const standby = { id: 'a', start_time: '2026-11-23T00:00:00', end_time: '2026-11-23T23:59:00', all_day: true };
        expect(findConflicts(candidate, [standby])).toEqual([]);
    });
});
