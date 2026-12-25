import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
    Plus, ChevronLeft, ChevronRight, MapPin, Clock, Users, Repeat,
    Trash2, Edit2, Copy, Check, CalendarPlus, RefreshCw, CalendarDays, List, Bell,
    CalendarClock, CalendarOff, Undo2, Car, Minus, X, CalendarRange, CalendarCheck,
    ChevronDown, ClipboardList, Tag, SlidersHorizontal, AlertTriangle, AlertCircle, Backpack, Stethoscope,
    type LucideIcon,
} from 'lucide-react';
import {
    format, startOfMonth, endOfMonth, startOfWeek, endOfWeek,
    eachDayOfInterval, isSameMonth, isToday, addMonths, subMonths, parseISO,
    addDays, subDays, addMinutes, differenceInMinutes, addWeeks,
} from 'date-fns';
import { Card, CardContent, Button, Dialog, Input, Textarea, Select, DatePicker } from '../components/ui';
import { api, API_BASE_URL } from '../lib/api';
import { serverUrl } from '../lib/serverUrl';
import { cn } from '../lib/utils';
import { useCircle } from '../contexts/CircleContext';
import { useNavigate } from 'react-router-dom';
import { useFeatures } from '../lib/features';
import { circleWeekStart, weekStartsOn, orderedIsoDays, inWeekOrder } from '../lib/weekStart';
import { useAuth } from '../contexts/AuthContext';
import { useWebSocketUpdates } from '../hooks/useWebSocketUpdates';
import { dateLocale, formatClock } from '../i18n/format';
import {
    NEW_EVENT_DEFAULTS, NEW_EVENT_TRAVEL_MINUTES, TRAVEL_MAX_MINUTES, TRAVEL_MIN_MINUTES,
    addParticipant, findConflicts, hasExtraDetails, isAllDayForm, longDatePattern, shiftClock, stepTravel, visibleFields,
} from '../lib/calendarForm';
import { PersonCombobox } from '../components/calendar/PersonCombobox';

// ─── Domain types ─────────────────────────────────────────────────────────────

// E60: "doctor" (Arzt) neben "medical", gleiche Farbe.
// "standby" (Bereitschaft): wer aus dem Kreis zuständig ist, immer ganztägig, nur admin und family.
type EventCategory = 'visit' | 'medical' | 'doctor' | 'nurse' | 'aide' | 'standby' | 'other';

const CATEGORIES: EventCategory[] = ['visit', 'doctor', 'medical', 'nurse', 'aide', 'standby', 'other'];
/** Categories a professional can create and manage (their own care visits). */
const PRO_CATEGORIES: EventCategory[] = ['visit', 'nurse', 'aide'];

/** Soft semantic palette: dot color + muted chip background per category. */
const CATEGORY_DOT: Record<EventCategory, string> = {
    visit: 'bg-primary',
    medical: 'bg-info',
    doctor: 'bg-info',
    nurse: 'bg-peach',
    aide: 'bg-warning',
    standby: 'bg-foreground',
    other: 'bg-muted-foreground',
};
const CATEGORY_CHIP: Record<EventCategory, string> = {
    visit: 'bg-primary-soft',
    medical: 'bg-info/10',
    doctor: 'bg-info/10',
    nurse: 'bg-peach/10',
    aide: 'bg-warning/10',
    standby: 'border border-input bg-card',
    other: 'bg-surface-2',
};

interface MemberData {
    id: string;
    name: string;
    color: string;
    role?: string;
}

/** One occurrence as returned by GET /api/events (recurrences already expanded). */
interface EventOccurrence {
    id: string;
    title: string;
    description?: string | null;
    category: EventCategory;
    start_time: string; // naive local "YYYY-MM-DDTHH:mm:ss"
    end_time: string | null;
    /** Ganztägig: ohne Uhrzeit anzeigen */
    all_day?: boolean;
    /** Beginn der ganzen Serie (start_time ist der Beginn dieses Vorkommens) */
    series_start?: string;
    location?: string | null;
    rrule?: string | null;
    member_ids: string[];
    members_data?: MemberData[];
    /** Fork: Teilnehmende ohne Konto (nur Namen). */
    guests?: string[];
    /** Fork: Fahrt in Minuten vor Beginn / nach Ende, null = keine Fahrt. */
    travel_to_minutes?: number | null;
    travel_back_minutes?: number | null;
    driver_to?: string | null;
    driver_back?: string | null;
    /** Fork: Was mitzunehmen ist (freier Text). */
    take_along?: string | null;
    /** E59: verknuepftes Arztgespraech (Taste "Zum Arztgespraech") */
    consultation_id?: string | null;
    /**
     * Fork: Kästchen „Jemand muss mitkommen“ / „Jemand muss fahren“. Abgehakt bleiben die Daten
     * gespeichert, gelten aber als nicht aktiv. null = älterer Termin: aktiv, wenn Daten da sind.
     */
    companion_needed?: boolean | null;
    travel_needed?: boolean | null;
    reminder_30min: boolean;
    reminder_1hour: boolean;
    notes?: string | null;
    created_by?: string | null;
    occurrence_date: string; // local "YYYY-MM-DD"
    is_recurring: boolean;
    moved?: boolean;
}

interface ContactOption {
    id: string;
    name: string;
    organization: string | null;
}

interface CircleMember {
    id: string;
    user_id: string;
    name: string;
    color: string;
    role: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** "YYYY-MM-DDTHH:mm:ss" -> "HH:mm" without any Date round-trip, for the form inputs. */
const timeOf = (value: string | null | undefined): string => (value ? value.slice(11, 16) : '');

/** Ecart maximal accepte par le serveur pour deplacer une occurrence. */
const MOVE_MAX_DAYS = 7;

// Le serveur pose un drapeau sur les occurrences deplacees ; on retombe sur la
// comparaison des jours pour que le reperage tienne meme sans ce drapeau.
const isMovedOccurrence = (occ: EventOccurrence): boolean =>
    occ.moved === true || (occ.is_recurring && occ.start_time.slice(0, 10) !== occ.occurrence_date);

/** Date locale naive attendue par l'API, sans detour par UTC. */
const toNaiveLocal = (value: Date): string => format(value, "yyyy-MM-dd'T'HH:mm:ss");

const RRULE_DAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;

interface RecurrenceForm {
    freq: '' | 'DAILY' | 'WEEKLY' | 'MONTHLY';
    byDays: string[];
    until: string; // "yyyy-MM-dd" or ''
}

/** Build the simple RRULE string understood by the server parser. */
const buildRRule = (rec: RecurrenceForm): string | null => {
    if (!rec.freq) return null;
    let rule = `FREQ=${rec.freq};INTERVAL=1`;
    if (rec.freq === 'WEEKLY' && rec.byDays.length > 0) {
        const ordered = RRULE_DAY_CODES.filter((code) => rec.byDays.includes(code));
        rule += `;BYDAY=${ordered.join(',')}`;
    }
    if (rec.until) rule += `;UNTIL=${rec.until.replace(/-/g, '')}`;
    return rule;
};

/** Read an existing RRULE back into the form (same subset as the server). */
const parseRRuleToForm = (text: string | null | undefined): RecurrenceForm => {
    const out: RecurrenceForm = { freq: '', byDays: [], until: '' };
    if (!text) return out;
    for (const part of text.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        const key = part.slice(0, eq).trim().toUpperCase();
        const value = part.slice(eq + 1).trim().toUpperCase();
        if (key === 'FREQ' && (value === 'DAILY' || value === 'WEEKLY' || value === 'MONTHLY')) {
            out.freq = value;
        } else if (key === 'BYDAY') {
            out.byDays = value.split(',').filter((code) => (RRULE_DAY_CODES as readonly string[]).includes(code));
        } else if (key === 'UNTIL' && /^\d{8}/.test(value)) {
            out.until = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
        }
    }
    return out;
};

// ─── Small UI pieces ──────────────────────────────────────────────────────────

const Switch: React.FC<{ checked: boolean; onChange: (value: boolean) => void; label: string }> = ({
    checked, onChange, label,
}) => (
    <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className="flex min-h-[48px] items-center gap-3 rounded-input px-1 text-left"
    >
        <span
            className={cn(
                'relative inline-flex h-6 w-10 shrink-0 items-center rounded-pill border transition-colors duration-fast ease-soft',
                checked ? 'border-primary bg-primary' : 'border-border-strong bg-surface-2'
            )}
        >
            <span
                className={cn(
                    'absolute h-4 w-4 rounded-full bg-surface shadow-surface transition-transform duration-fast ease-soft',
                    checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
                )}
            />
        </span>
        <span className="text-body text-foreground">{label}</span>
    </button>
);

/** Gleiche Regel wie isCompanionActive im Server (eventExtras.ts). */
const isCompanionActive = (occ: EventOccurrence): boolean =>
    occ.companion_needed ?? ((occ.member_ids ?? []).length > 0 || (occ.guests ?? []).length > 0);

/** Gleiche Regel wie isTravelActive im Server (eventExtras.ts). */
const isTravelActive = (occ: EventOccurrence): boolean =>
    occ.travel_needed ?? (occ.travel_to_minutes != null || occ.travel_back_minutes != null);

const CategoryDot: React.FC<{ category: EventCategory; className?: string }> = ({ category, className }) => (
    <span className={cn('inline-block h-2 w-2 shrink-0 rounded-full', CATEGORY_DOT[category], className)} aria-hidden="true" />
);

/**
 * Abschnitt im Terminformular: Überschrift mit Symbol.
 * Wahlweise einklappbar (onToggle) oder mit Kästchen zum Ankreuzen (onCheckedChange):
 * angekreuzt klappt der Abschnitt auf. `alert` färbt ihn rot, solange etwas offen ist.
 */
const FormSection: React.FC<{
    id: string;
    icon: LucideIcon;
    title: string;
    /** Kurzinfo neben der Überschrift, solange der Abschnitt zu ist. */
    summary?: string;
    open?: boolean;
    onToggle?: () => void;
    /** Text links vom Kästchen rechts in der Überschrift, z. B. „Benötigt“. */
    checkLabel?: string;
    onCheckedChange?: (checked: boolean) => void;
    /** Hinweis in Rot, z. B. „Noch offen: Wer fährt?“. */
    alert?: string;
    children: React.ReactNode;
}> = ({ id, icon: Icon, title, summary, open = true, onToggle, checkLabel, onCheckedChange, alert, children }) => {
    const titleContent = (
        <>
            <Icon className="h-6 w-6 shrink-0 text-primary" aria-hidden="true" />
            <span className="min-w-0 flex-1">
                {title}
                {onToggle && !open && summary && (
                    <span className="block text-body font-normal text-muted-foreground">{summary}</span>
                )}
            </span>
        </>
    );
    const body = open && (
        <div id={`${id}-body`} className="mt-3 space-y-4">
            {alert && (
                <p id={`${id}-alert`} className="flex items-start gap-2 text-body font-medium text-danger">
                    <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                    {alert}
                </p>
            )}
            {children}
        </div>
    );

    if (onCheckedChange) {
        return (
            <section
                aria-labelledby={`${id}-title`}
                className={cn(
                    'border-t border-border pt-4 first-of-type:border-t-0 first-of-type:pt-0',
                    alert && open && 'rounded-input border border-danger/40 bg-danger/10 p-3 first-of-type:border-t first-of-type:p-3'
                )}
            >
                <div className="flex min-h-[48px] items-center gap-3">
                    <h3 id={`${id}-title`} className="min-w-0 flex-1 text-h2 text-foreground">
                        <span className="flex items-center gap-3">{titleContent}</span>
                    </h3>
                    <label className="flex min-h-[48px] shrink-0 cursor-pointer items-center gap-3 rounded-input pl-2 text-body text-foreground">
                        <span id={`${id}-check`}>{checkLabel}</span>
                        <input
                            type="checkbox"
                            checked={open}
                            onChange={(e) => onCheckedChange(e.target.checked)}
                            aria-labelledby={`${id}-title ${id}-check`}
                            aria-controls={`${id}-body`}
                            aria-describedby={alert && open ? `${id}-alert` : undefined}
                            className="h-6 w-6 shrink-0 cursor-pointer accent-primary"
                        />
                    </label>
                </div>
                {body}
            </section>
        );
    }

    return (
        <section aria-labelledby={`${id}-title`} className="border-t border-border pt-4 first-of-type:border-t-0 first-of-type:pt-0">
            <h3 id={`${id}-title`} className="text-h2 text-foreground">
                {onToggle ? (
                    <button
                        type="button"
                        aria-expanded={open}
                        aria-controls={`${id}-body`}
                        onClick={onToggle}
                        className="flex min-h-[48px] w-full items-center gap-3 rounded-input text-left transition-colors duration-fast hover:bg-surface-2/60"
                    >
                        {titleContent}
                        <ChevronDown
                            className={cn('h-6 w-6 shrink-0 text-muted-foreground transition-transform duration-fast', open && 'rotate-180')}
                            aria-hidden="true"
                        />
                    </button>
                ) : (
                    <span className="flex min-h-[48px] items-center gap-3">{titleContent}</span>
                )}
            </h3>
            {body}
        </section>
    );
};

// ─── Form state ───────────────────────────────────────────────────────────────

interface EventForm {
    title: string;
    category: EventCategory;
    /** Kästchen „Ganztägig“. Bei Bereitschaft gilt es immer (isAllDayForm). */
    allDay: boolean;
    date: string;       // yyyy-MM-dd
    startTime: string;  // HH:mm
    endTime: string;    // HH:mm or ''
    location: string;
    member_ids: string[];
    guests: string[];
    travelTo: number | null;    // Minuten vor Beginn, null = keine Hinfahrt
    travelBack: number | null;  // Minuten nach Ende, null = keine Rückfahrt
    driverTo: string;
    driverBack: string;
    /** true, sobald der Fahrer der Rückfahrt von Hand geändert wurde. */
    driverBackEdited: boolean;
    notes: string;
    /** Fork: Was mitzunehmen ist. */
    takeAlong: string;
    /** Fork: Kästchen „Jemand muss mitkommen“. */
    companionNeeded: boolean;
    /** Fork: Kästchen „Jemand muss fahren“. Aus = keine Fahrt speichern. */
    travelNeeded: boolean;
    reminder_30min: boolean;
    reminder_1hour: boolean;
    recurrence: RecurrenceForm;
}

const emptyForm = (): EventForm => ({
    title: '',
    category: 'other',
    allDay: false,
    date: format(new Date(), 'yyyy-MM-dd'),
    startTime: '09:00',
    location: '',
    member_ids: [],
    guests: [],
    // Fork: Standard ist ohne Fahrt.
    travelTo: null,
    travelBack: null,
    driverTo: '',
    driverBack: '',
    driverBackEdited: false,
    notes: '',
    takeAlong: '',
    companionNeeded: false,
    travelNeeded: false,
    ...NEW_EVENT_DEFAULTS,
    recurrence: { freq: '', byDays: [], until: '' },
});

// ─── Page ─────────────────────────────────────────────────────────────────────


// ─── Tages- und Wochenansicht (Fork) ──────────────────────────────────────────

type CalendarView = 'day' | 'week' | 'month' | 'list';

/** Überschrift der Wochenansicht, z. B. "9. – 15. Nov. 2026". */
const weekRangeLabel = (start: Date, end: Date, lang: string): string => {
    const l = (lang || '').slice(0, 2).toLowerCase();
    const [short, long] = l === 'de'
        ? ['d. MMM', 'd. MMM yyyy']
        : l === 'en' ? ['MMM d', 'MMM d, yyyy'] : ['d MMM', 'd MMM yyyy'];
    return `${format(start, short, { locale: dateLocale() })} – ${format(end, long, { locale: dateLocale() })}`;
};

const Calendar: React.FC = () => {
    const { t, i18n } = useTranslation(['calendar', 'common']);
    const longDate = (withYear: boolean) => longDatePattern(i18n.language, withYear);
    const { activeCircle, myRole, canWriteContent } = useCircle();
    const navigate = useNavigate();
    const { isOn: featureOn } = useFeatures();
    const consultationsOn = featureOn('consultations') && myRole !== 'neighbor';
    const [linking, setLinking] = useState(false);
    /** E59: Arzttermin ohne Gespraech: Gespraech anlegen und mit dem Termin verknuepfen. */
    const prepareConsultation = async (occ: EventOccurrence) => {
        setLinking(true);
        try {
            const res = await api.post<{ success: boolean; data: { id: string } | null }>('/api/consultations', {
                event_id: occ.id,
                doctor_name: occ.title,
                scheduled_at: occ.start_time.slice(0, 16),
                location: occ.location ?? null,
            });
            if (res.data?.id) navigate(`/consultations/${res.data.id}`);
        } catch {
            setError(t('calendar:consultation.linkError'));
        } finally {
            setLinking(false);
        }
    };
    const { user } = useAuth();

    const [currentDate, setCurrentDate] = useState(new Date());
    // Fork: Der Kalender öffnet immer in der Wochenansicht.
    const [view, setView] = useState<CalendarView>('week');
    const [occurrences, setOccurrences] = useState<EventOccurrence[]>([]);
    const [members, setMembers] = useState<CircleMember[]>([]);
    const [contacts, setContacts] = useState<ContactOption[]>([]);
    // Eingabefeld für eine neue teilnehmende Person (noch nicht hinzugefügt).
    const [personInput, setPersonInput] = useState('');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    const [selected, setSelected] = useState<EventOccurrence | null>(null);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingRecurring, setEditingRecurring] = useState(false);
    const [formData, setFormData] = useState<EventForm>(emptyForm());
    // Einklappbare Abschnitte: neu zugeklappt, beim Bearbeiten offen, wenn etwas drin steht.
    const [showMore, setShowMore] = useState(false);
    const [showTakeAlong, setShowTakeAlong] = useState(false);
    // Termine rund um das gewählte Datum, für den Hinweis auf Überschneidungen.
    const [formDayEvents, setFormDayEvents] = useState<EventOccurrence[]>([]);
    const [saving, setSaving] = useState(false);

    // Occurrence isolee d'une serie : deplacement ponctuel, sans toucher a la regle.
    const [moveTarget, setMoveTarget] = useState<EventOccurrence | null>(null);
    const [moveDate, setMoveDate] = useState('');
    const [moveTime, setMoveTime] = useState('');
    const [occurrenceBusy, setOccurrenceBusy] = useState(false);

    const [feedToken, setFeedToken] = useState<string | null>(null);
    const [feedBusy, setFeedBusy] = useState(false);
    const [feedCopied, setFeedCopied] = useState(false);

    const canCreate = canWriteContent || myRole === 'professional';
    const categoryChoices = canWriteContent ? CATEGORIES : PRO_CATEGORIES;

    const canManage = (occ: EventOccurrence): boolean => {
        if (canWriteContent) return true;
        if (myRole === 'professional') {
            return occ.created_by === user?.id && PRO_CATEGORIES.includes(occ.category);
        }
        return false;
    };

    // ── Data loading (refetched on month change, circle change, WS push) ──────
    const monthStart = startOfMonth(currentDate);
    // Premier jour de la semaine : reglage du cercle (lundi par defaut).
    const weekStart = circleWeekStart(activeCircle);
    const gridStart = startOfWeek(monthStart, { weekStartsOn: weekStartsOn(weekStart) });
    const gridEnd = endOfWeek(endOfMonth(currentDate), { weekStartsOn: weekStartsOn(weekStart) });

    const loadEvents = async () => {
        if (!activeCircle) return;
        try {
            const from = format(gridStart, 'yyyy-MM-dd');
            const to = format(gridEnd, 'yyyy-MM-dd');
            const response = await api.get<{ success: boolean; data: EventOccurrence[] }>(
                `/api/events?from=${from}&to=${to}`
            );
            if (response.success) {
                setOccurrences(response.data);
                setError('');
            }
        } catch (err) {
            console.error('Failed to load events:', err);
            setError(err instanceof Error ? err.message : t('calendar:errors.load'));
        } finally {
            setLoading(false);
        }
    };

    const loadMembers = async () => {
        if (!activeCircle) return;
        try {
            const response = await api.get<{ success: boolean; data: { members: CircleMember[] } }>(
                `/api/circles/${activeCircle.id}`
            );
            if (response.success) setMembers(response.data.members ?? []);
        } catch (err) {
            console.error('Failed to load circle members:', err);
        }
    };

    const loadFeedToken = async () => {
        try {
            const response = await api.get<{ success: boolean; data: { token: string | null } }>('/api/calendar/token');
            if (response.success) setFeedToken(response.data.token);
        } catch (err) {
            console.error('Failed to load calendar token:', err);
        }
    };

    useEffect(() => {
        setLoading(true);
        void loadEvents();
        // weekStart deplace les bords de la grille : le dimanche ajoute doit etre charge.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentDate, activeCircle?.id, weekStart]);

    useEffect(() => {
        void loadMembers();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeCircle?.id]);

    useEffect(() => { void loadFeedToken(); }, []);

    // Kontakte nur als Vorschläge für Teilnehmende und Fahrer: Fehler stören die Seite nicht.
    useEffect(() => {
        if (!activeCircle) return;
        api.get<{ success: boolean; data: ContactOption[] }>('/api/contacts')
            .then((response) => {
                if (response.success) setContacts(response.data);
            })
            .catch((err) => console.error('Failed to load contacts:', err));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeCircle?.id]);

    // Vorschlagsliste: Mitglieder des Kreises, dann Kontakte, ohne doppelte Namen.
    const personSuggestions = useMemo(() => {
        const seen = new Set<string>();
        const list: { key: string; name: string; hint: string }[] = [];
        for (const member of members) {
            const k = member.name.trim().toLocaleLowerCase('de');
            if (!k || seen.has(k)) continue;
            seen.add(k);
            list.push({ key: `m-${member.id}`, name: member.name, hint: '' });
        }
        for (const contact of contacts) {
            const k = contact.name.trim().toLocaleLowerCase('de');
            if (!k || seen.has(k)) continue;
            seen.add(k);
            list.push({ key: `c-${contact.id}`, name: contact.name, hint: contact.organization || '' });
        }
        return list;
    }, [members, contacts]);

    useWebSocketUpdates('events', () => { void loadEvents(); });

    // Termine um das Datum im Formular laden (auch außerhalb des angezeigten Monats).
    // Eine Woche Rand, weil einzeln verschobene Wiederholungen bis 7 Tage wandern.
    useEffect(() => {
        if (!dialogOpen || !activeCircle || !/^\d{4}-\d{2}-\d{2}$/.test(formData.date)) {
            setFormDayEvents([]);
            return;
        }
        let cancelled = false;
        const day = parseISO(formData.date);
        const from = format(subDays(day, MOVE_MAX_DAYS), 'yyyy-MM-dd');
        const to = format(addDays(day, MOVE_MAX_DAYS), 'yyyy-MM-dd');
        api.get<{ success: boolean; data: EventOccurrence[] }>(`/api/events?from=${from}&to=${to}`)
            .then((response) => {
                if (!cancelled && response.success) setFormDayEvents(response.data);
            })
            .catch((err) => {
                console.error('Failed to load events for conflict check:', err);
                if (!cancelled) setFormDayEvents([]);
            });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [dialogOpen, formData.date, activeCircle?.id]);

    const conflicts = useMemo(() => {
        // Ganztägige Einträge belegen keine Uhrzeit.
        if (isAllDayForm(formData.category, formData.allDay)) return [];
        if (!formData.startTime || !/^\d{4}-\d{2}-\d{2}$/.test(formData.date)) return [];
        const candidate = {
            start_time: `${formData.date}T${formData.startTime}:00`,
            end_time: formData.endTime && formData.endTime > formData.startTime ? `${formData.date}T${formData.endTime}:00` : null,
            travel_to_minutes: formData.travelNeeded ? formData.travelTo : null,
            travel_back_minutes: formData.travelNeeded ? formData.travelBack : null,
        };
        return findConflicts(candidate, formDayEvents, editingId)
            .sort((a, b) => a.start_time.localeCompare(b.start_time));
    }, [formData.category, formData.allDay, formData.date, formData.startTime, formData.endTime, formData.travelTo, formData.travelBack, formData.travelNeeded, formDayEvents, editingId]);

    // ── Derived ───────────────────────────────────────────────────────────────
    const occurrencesByDay = useMemo(() => {
        const map = new Map<string, EventOccurrence[]>();
        for (const occ of occurrences) {
            const list = map.get(occ.occurrence_date);
            if (list) list.push(occ);
            else map.set(occ.occurrence_date, [occ]);
        }
        return map;
    }, [occurrences]);

    const monthPrefix = format(currentDate, 'yyyy-MM');
    const listDays = useMemo(
        () => [...occurrencesByDay.keys()].filter((d) => d.startsWith(monthPrefix)).sort(),
        [occurrencesByDay, monthPrefix]
    );

    const calendarDays = eachDayOfInterval({ start: gridStart, end: gridEnd });
    // Die Woche des gewählten Tages liegt immer im geladenen Monatsraster.
    const weekStartDate = startOfWeek(currentDate, { weekStartsOn: weekStartsOn(weekStart) });
    const weekEndDate = endOfWeek(currentDate, { weekStartsOn: weekStartsOn(weekStart) });
    const weekDates = eachDayOfInterval({ start: weekStartDate, end: weekEndDate });
    // Les traductions restent rangees du lundi au dimanche ; seul l'affichage tourne.
    const weekDays = inWeekOrder(t('common:daysShort', { returnObjects: true }) as string[], weekStart);
    const dayLetters = t('calendar:form.dayLetters', { returnObjects: true }) as string[];

    // ── Create / edit ─────────────────────────────────────────────────────────
    const openCreate = (date?: Date) => {
        setEditingId(null);
        setEditingRecurring(false);
        // Standard „Sonstige“; Fachkräfte dürfen nur Pflege-Kategorien, für sie bleibt es „Besuch“.
        setFormData({
            ...emptyForm(),
            category: categoryChoices.includes('other') ? 'other' : categoryChoices[0],
            date: format(date ?? new Date(), 'yyyy-MM-dd'),
        });
        setPersonInput('');
        setShowMore(false);
        setShowTakeAlong(false);
        setError('');
        setDialogOpen(true);
    };

    const formFromOccurrence = (occ: EventOccurrence): EventForm => ({
        title: occ.title,
        category: occ.category,
        allDay: occ.all_day === true,
        date: occ.start_time.slice(0, 10),
        // Ganztägig: übliche Vorgaben, falls das Kästchen wieder abgewählt wird.
        startTime: occ.all_day ? emptyForm().startTime : timeOf(occ.start_time),
        endTime: occ.all_day ? '' : timeOf(occ.end_time),
        location: occ.location || '',
        member_ids: occ.member_ids || [],
        guests: occ.guests || [],
        travelTo: occ.travel_to_minutes ?? null,
        travelBack: occ.travel_back_minutes ?? null,
        driverTo: occ.driver_to || '',
        driverBack: occ.driver_back || '',
        driverBackEdited: (occ.driver_back || '') !== (occ.driver_to || ''),
        notes: occ.notes || '',
        takeAlong: occ.take_along || '',
        companionNeeded: isCompanionActive(occ),
        travelNeeded: isTravelActive(occ),
        reminder_30min: occ.reminder_30min,
        reminder_1hour: occ.all_day ? NEW_EVENT_DEFAULTS.reminder_1hour : occ.reminder_1hour,
        recurrence: parseRRuleToForm(occ.rrule),
    });

    // Gemeinsamer Teil von Bearbeiten und Duplizieren.
    const openFormWith = (form: EventForm) => {
        setSelected(null);
        setFormData(form);
        setPersonInput('');
        // Ort und Teilnehmende stehen jetzt außerhalb von „Weitere Angaben“.
        // Mehrere ganze Tage stehen schon oben im Feld „Bis“.
        const severalDays = isAllDayForm(form.category, form.allDay) && form.recurrence.freq === 'DAILY';
        setShowMore(hasExtraDetails({
            ...form, location: '', member_ids: [], recurrence: severalDays ? { freq: '' } : form.recurrence,
        }));
        setShowTakeAlong(form.takeAlong.trim() !== '');
        setError('');
        setDialogOpen(true);
    };

    const openEdit = (occ: EventOccurrence) => {
        setEditingId(occ.id);
        setEditingRecurring(occ.is_recurring);
        const form = formFromOccurrence(occ);
        // Mehrere ganze Tage: immer ab dem ersten Tag bearbeiten, auch wenn ein späterer angetippt wurde.
        openFormWith(occ.all_day && occ.is_recurring && occ.series_start
            ? { ...form, date: occ.series_start.slice(0, 10) }
            : form);
    };

    // Duplizieren: Formular „Neuer Termin“ mit allen Angaben und gleichem Datum.
    // Die Kopie ist immer ein Einzeltermin; gespeichert wird erst mit „Erstellen“.
    const openDuplicate = (occ: EventOccurrence) => {
        setEditingId(null);
        setEditingRecurring(false);
        openFormWith({ ...formFromOccurrence(occ), recurrence: emptyForm().recurrence });
    };

    // ── Formular je Kategorie ─────────────────────────────────────────────────
    const isStandby = formData.category === 'standby';
    const allDay = isAllDayForm(formData.category, formData.allDay);
    const fields = visibleFields(formData);

    /** Hinweis passend zur Kategorie, sonst der allgemeine Text. */
    const hint = (field: string, fallback: string): string =>
        t(`calendar:form.hints.${formData.category}.${field}`, { defaultValue: t(fallback) });

    // Bereitschaft braucht keinen eigenen Titel: vorausfüllen, beim Wechsel wieder entfernen.
    const selectCategory = (category: EventCategory) => {
        const standbyTitle = t('calendar:categories.standby');
        // Aus mehreren ganzen Tagen wird ein Termin mit Uhrzeit: die Wiederholung sichtbar machen.
        if (allDay && !isAllDayForm(category, formData.allDay) && formData.recurrence.freq) setShowMore(true);
        setFormData((prev) => ({
            ...prev,
            category,
            title: category === 'standby'
                ? prev.title.trim() || standbyTitle
                : prev.title === standbyTitle ? '' : prev.title,
        }));
    };

    /** „Bis“ bei ganzen Tagen: jeden Tag bis zu diesem Datum. */
    const setLastDay = (value: string) => {
        setFormData((prev) => ({
            ...prev,
            recurrence: { freq: value ? 'DAILY' : '', byDays: [], until: value },
        }));
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');

        if (!formData.title.trim()) {
            setError(t('calendar:errors.titleRequired'));
            return;
        }
        if (!formData.date) {
            setError(t(allDay ? 'calendar:errors.dateRequired' : 'calendar:errors.startRequired'));
            return;
        }
        if (!allDay && !formData.startTime) {
            setError(t('calendar:errors.startRequired'));
            return;
        }
        if (allDay && formData.recurrence.freq && formData.recurrence.until && formData.recurrence.until < formData.date) {
            setError(t('calendar:errors.untilBeforeStart'));
            return;
        }
        if (!allDay && formData.endTime && formData.endTime < formData.startTime) {
            setError(t('calendar:errors.endAfterStart'));
            return;
        }

        // Ein eingetippter, aber nicht hinzugefügter Name geht nicht verloren.
        // Abgehakte Kästchen klappen nur ein: Teilnehmende und Fahrt bleiben gespeichert,
        // gelten aber als nicht aktiv (keine Anzeige, keine Erinnerung vor der Abfahrt).
        const people = addParticipant(formData, personInput, members);
        if (isStandby && people.member_ids.length === 0 && people.guests.length === 0) {
            setError(t('calendar:errors.standbyPerson'));
            return;
        }
        // „Bis“ am selben Tag ist ein einzelner Tag, keine Wiederholung.
        const singleDay = allDay && formData.recurrence.freq === 'DAILY' && formData.recurrence.until === formData.date;
        const travelTo = formData.travelTo;
        const travelBack = formData.travelBack;

        const payload = {
            title: formData.title.trim(),
            category: formData.category,
            all_day: allDay,
            start_time: `${formData.date}T${allDay ? '00:00' : formData.startTime}:00`,
            end_time: allDay
                ? `${formData.date}T23:59:00`
                : formData.endTime ? `${formData.date}T${formData.endTime}:00` : null,
            location: formData.location,
            notes: formData.notes,
            member_ids: people.member_ids,
            guests: people.guests,
            travel_to_minutes: travelTo,
            travel_back_minutes: travelBack,
            driver_to: travelTo === null ? null : formData.driverTo,
            driver_back: travelBack === null ? null : formData.driverBack,
            take_along: formData.takeAlong,
            companion_needed: isStandby || formData.companionNeeded,
            travel_needed: !allDay && formData.travelNeeded,
            reminder_30min: !allDay && formData.reminder_30min,
            reminder_1hour: !allDay && formData.reminder_1hour,
            rrule: singleDay ? null : buildRRule(formData.recurrence),
        };

        setSaving(true);
        try {
            if (editingId) {
                await api.put(`/api/events/${editingId}`, payload);
            } else {
                await api.post('/api/events', payload);
            }
            setDialogOpen(false);
            setPersonInput('');
            void loadEvents();
        } catch (err) {
            console.error('Failed to save event:', err);
            setError(err instanceof Error ? err.message : t('calendar:errors.save'));
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (occ: EventOccurrence) => {
        const message = occ.is_recurring
            ? `${t('calendar:confirmDelete')} ${t('calendar:deleteRecurringHint')}`
            : t('calendar:confirmDelete');
        if (!window.confirm(message)) return;
        try {
            await api.delete(`/api/events/${occ.id}`);
            setSelected(null);
            setDialogOpen(false);
            void loadEvents();
        } catch (err) {
            console.error('Failed to delete event:', err);
            setError(err instanceof Error ? err.message : t('calendar:errors.delete'));
        }
    };

    // ── Occurrence unique d'une serie ─────────────────────────────────────────
    // L'occurrence est identifiee par son jour d'origine : c'est la cle sous
    // laquelle le serveur range l'exception, meme apres un deplacement.
    const skipOccurrence = async (occ: EventOccurrence) => {
        if (!window.confirm(t('calendar:occurrence.confirmSkip'))) return;
        setOccurrenceBusy(true);
        try {
            await api.put(`/api/events/${occ.id}/occurrences/${occ.occurrence_date}`, { action: 'skip' });
            setSelected(null);
            setError('');
            void loadEvents();
        } catch (err) {
            console.error('Failed to skip occurrence:', err);
            setError(err instanceof Error ? err.message : t('calendar:errors.skipOccurrence'));
        } finally {
            setOccurrenceBusy(false);
        }
    };

    const restoreOccurrence = async (occ: EventOccurrence) => {
        setOccurrenceBusy(true);
        try {
            await api.delete(`/api/events/${occ.id}/occurrences/${occ.occurrence_date}`);
            setSelected(null);
            setError('');
            void loadEvents();
        } catch (err) {
            console.error('Failed to restore occurrence:', err);
            setError(err instanceof Error ? err.message : t('calendar:errors.restoreOccurrence'));
        } finally {
            setOccurrenceBusy(false);
        }
    };

    const openMove = (occ: EventOccurrence) => {
        setSelected(null);
        setMoveTarget(occ);
        setMoveDate(occ.start_time.slice(0, 10));
        setMoveTime(timeOf(occ.start_time)); // ganztägig: 00:00, das Feld ist dann ausgeblendet
        setError('');
    };

    const submitMove = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!moveTarget) return;
        if (!moveDate || !moveTime) {
            setError(t('calendar:errors.startRequired'));
            return;
        }

        const start = parseISO(`${moveDate}T${moveTime}:00`);
        // On reporte la duree de l'occurrence pour que le creneau reste le meme
        // une fois deplace ; sans heure de fin, l'evenement reste ponctuel.
        const duration = moveTarget.end_time
            ? differenceInMinutes(parseISO(moveTarget.end_time), parseISO(moveTarget.start_time))
            : 0;

        setOccurrenceBusy(true);
        try {
            await api.put(`/api/events/${moveTarget.id}/occurrences/${moveTarget.occurrence_date}`, {
                action: 'move',
                start_time: toNaiveLocal(start),
                end_time: duration > 0 ? toNaiveLocal(addMinutes(start, duration)) : null,
            });
            setMoveTarget(null);
            setError('');
            void loadEvents();
        } catch (err) {
            console.error('Failed to move occurrence:', err);
            setError(err instanceof Error ? err.message : t('calendar:errors.moveOccurrence'));
        } finally {
            setOccurrenceBusy(false);
        }
    };

    const addPerson = () => {
        setFormData((prev) => ({ ...prev, ...addParticipant(prev, personInput, members) }));
        setPersonInput('');
    };

    const pickPerson = (name: string) => {
        setFormData((prev) => ({ ...prev, ...addParticipant(prev, name, members) }));
        setPersonInput('');
    };

    /** Schon eingetragene Namen, damit sie nicht noch einmal vorgeschlagen werden. */
    const selectedPersonNames = [
        ...formData.member_ids.map((id) => members.find((m) => m.id === id)?.name ?? ''),
        ...formData.guests,
    ].filter(Boolean);

    const removeMember = (memberId: string) => {
        setFormData((prev) => ({ ...prev, member_ids: prev.member_ids.filter((id) => id !== memberId) }));
    };

    const removeGuest = (name: string) => {
        setFormData((prev) => ({ ...prev, guests: prev.guests.filter((g) => g !== name) }));
    };

    // Der Fahrer der Hinfahrt gilt auch für die Rückfahrt, bis diese von Hand geändert wird.
    const setDriverTo = (value: string) => {
        setFormData((prev) => ({
            ...prev,
            driverTo: value,
            driverBack: prev.driverBackEdited ? prev.driverBack : value,
        }));
    };

    const toggleByDay = (code: string) => {
        setFormData((prev) => ({
            ...prev,
            recurrence: {
                ...prev.recurrence,
                byDays: prev.recurrence.byDays.includes(code)
                    ? prev.recurrence.byDays.filter((c) => c !== code)
                    : [...prev.recurrence.byDays, code],
            },
        }));
    };

    // ── iCal feed ─────────────────────────────────────────────────────────────
    // Le flux est servi par l'API, qui peut avoir son propre domaine (voir lib/serverUrl).
    const feedUrl = feedToken ? serverUrl(API_BASE_URL, window.location.origin, `/api/calendar/feed/${feedToken}.ics`) : '';
    const feedWebcalUrl = feedUrl.replace(/^https?:\/\//, 'webcal://');

    const generateFeedToken = async () => {
        if (feedToken && !window.confirm(t('calendar:feed.confirmRegen'))) return;
        setFeedBusy(true);
        try {
            const response = await api.post<{ success: boolean; data: { token: string } }>('/api/calendar/token', {});
            if (response.success) {
                setFeedToken(response.data.token);
                setFeedCopied(false);
            }
        } catch (err) {
            console.error('Failed to generate calendar token:', err);
            setError(err instanceof Error ? err.message : t('calendar:errors.feed'));
        } finally {
            setFeedBusy(false);
        }
    };

    const copyFeedUrl = async () => {
        try {
            await navigator.clipboard.writeText(feedUrl);
            setFeedCopied(true);
            setTimeout(() => setFeedCopied(false), 2000);
        } catch {
            /* clipboard unavailable */
        }
    };

    // ── Rendering helpers ─────────────────────────────────────────────────────
    const occurrenceTimeRange = (occ: EventOccurrence) =>
        occ.all_day ? t('calendar:allDay') : occ.end_time ? `${formatClock(occ.start_time)} - ${formatClock(occ.end_time)}` : formatClock(occ.start_time);

    /** Mehrere ganze Tage am Stück: „Vom … bis …“, sonst null. */
    const allDayRange = (occ: EventOccurrence): string | null => {
        const rule = parseRRuleToForm(occ.rrule);
        if (!occ.all_day || rule.freq !== 'DAILY' || !rule.until || !occ.series_start) return null;
        const label = (day: string) => format(parseISO(day), longDate(false), { locale: dateLocale() });
        return t('calendar:allDayRange', { from: label(occ.series_start.slice(0, 10)), to: label(rule.until) });
    };

    // Fork: Uhrzeit "HH:mm" eines Tages in der Schreibweise der Sprache.
    const clockAt = (day: string, clock: string) => formatClock(`${day}T${clock}:00`);

    /** Hin- und Rückfahrt eines Termins als lesbare Zeilen (leer, wenn keine Fahrt). */
    const travelLines = (occ: EventOccurrence): { key: string; text: string; driver: string }[] => {
        const lines: { key: string; text: string; driver: string }[] = [];
        // Abgehaktes Kästchen „Jemand muss fahren“: Fahrt bleibt gespeichert, wird aber nicht gezeigt.
        if (!isTravelActive(occ)) return lines;
        const day = occ.start_time.slice(0, 10);
        if (occ.travel_to_minutes) {
            lines.push({
                key: 'to',
                text: t('calendar:card.travelTo', {
                    time: clockAt(day, shiftClock(timeOf(occ.start_time), -occ.travel_to_minutes)),
                }),
                driver: (occ.driver_to || '').trim(),
            });
        }
        if (occ.travel_back_minutes) {
            const base = occ.end_time || occ.start_time;
            lines.push({
                key: 'back',
                text: t('calendar:card.travelBack', { time: formatClock(base) }),
                driver: (occ.driver_back || '').trim(),
            });
        }
        return lines;
    };

    /** true, wenn eine Fahrt eingetragen ist, aber noch niemand fährt. */
    const travelWithoutDriver = (occ: EventOccurrence): boolean =>
        travelLines(occ).some((line) => !line.driver);

    /** Namen aller Teilnehmenden (Mitglieder und frei eingetragene), leer bei abgehaktem Kästchen. */
    const participantNames = (occ: EventOccurrence): string[] => isCompanionActive(occ)
        ? [...(occ.members_data ?? []).map((m) => m.name), ...(occ.guests ?? [])]
        : [];

    /** true, wenn jemand mitkommen muss, aber noch niemand eingetragen ist. */
    const companionMissing = (occ: EventOccurrence): boolean =>
        occ.category !== 'standby' && isCompanionActive(occ) && participantNames(occ).length === 0;

    /** Etwas ist noch offen: Fahrdienst oder Begleitung. */
    const hasOpenIssue = (occ: EventOccurrence): boolean =>
        travelWithoutDriver(occ) || companionMissing(occ);

    /** Mitnehmen und offene Begleitung, für Karte und Detailansicht. */
    const renderTakeAlongAndCompanion = (occ: EventOccurrence) => (
        <>
            {companionMissing(occ) && (
                <span className="mt-1 flex items-start gap-2 rounded-input border border-danger/40 bg-danger/10 px-2 py-1 text-body text-danger">
                    <AlertCircle className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{t('calendar:card.companionMissing')}</span>
                </span>
            )}
            {occ.take_along && (
                <span className="mt-1 flex items-start gap-2 text-body text-muted-foreground">
                    <Backpack className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="whitespace-pre-wrap">{t('calendar:card.takeAlong', { text: occ.take_along })}</span>
                </span>
            )}
        </>
    );

    /** Hin- und Rückfahrt wie die übrigen Angaben. Ohne Fahrdienst hellrot markiert. */
    const renderTravel = (occ: EventOccurrence) => {
        const lines = travelLines(occ);
        if (lines.length === 0) return null;
        return (
            <>
                {lines.map((line) => (
                    <span
                        key={line.key}
                        className={cn(
                            'mt-1 flex items-start gap-2 text-body',
                            line.driver ? 'text-muted-foreground' : 'rounded-input border border-danger/40 bg-danger/10 px-2 py-1 text-danger'
                        )}
                    >
                        {line.driver
                            ? <Car className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />
                            : <AlertCircle className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />}
                        <span>
                            {line.text} · {line.driver
                                ? t('calendar:card.driver', { name: line.driver })
                                : t('calendar:card.driverMissing')}
                        </span>
                    </span>
                ))}
            </>
        );
    };

    /** Terminkarte für Liste und Tagesansicht. */
    const renderEventCard = (occ: EventOccurrence) => (
        <button
            type="button"
            key={`${occ.id}-${occ.occurrence_date}-${occ.start_time}`}
            onClick={() => setSelected(occ)}
            className="flex w-full min-h-[56px] items-start gap-3 px-4 py-3 text-left transition-colors duration-fast hover:bg-surface-2/60"
        >
            <CategoryDot category={occ.category} className="mt-2 h-3 w-3" />
            <span className="min-w-0 flex-1">
                <span className="block text-body font-semibold tabular-nums text-foreground">{occurrenceTimeRange(occ)}</span>
                <span className="block text-body font-medium text-foreground">{occ.title}</span>
                {t(`calendar:categories.${occ.category}`) !== occ.title && (
                    <span className="block text-body text-muted-foreground">
                        {t(`calendar:categories.${occ.category}`)}
                    </span>
                )}
                {occ.location && (
                    <span className="mt-1 flex items-start gap-2 text-body text-muted-foreground">
                        <MapPin className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>{occ.location}</span>
                    </span>
                )}
                {participantNames(occ).length > 0 && (
                    <span className="mt-1 flex items-start gap-2 text-body text-muted-foreground">
                        <Users className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>{participantNames(occ).join(', ')}</span>
                    </span>
                )}
                {renderTravel(occ)}
                {renderTakeAlongAndCompanion(occ)}
                {occ.notes && (
                    <span className="mt-1 block whitespace-pre-wrap text-body text-foreground">{occ.notes}</span>
                )}
            </span>
            {isMovedOccurrence(occ) && (
                <CalendarClock
                    className="mt-1 h-5 w-5 shrink-0 text-muted-foreground"
                    aria-label={t('calendar:occurrence.movedBadge')}
                />
            )}
            {occ.is_recurring && (
                <Repeat className="mt-1 h-5 w-5 shrink-0 text-muted-foreground" aria-label={t('calendar:recurring')} />
            )}
        </button>
    );

    /** Eine Fahrt im Formular: Dauer in 15-Minuten-Schritten, Fahrer, Entfernen. */
    const renderTravelRow = (kind: 'to' | 'back') => {
        const minutes = kind === 'to' ? formData.travelTo : formData.travelBack;
        const field = kind === 'to' ? 'travelTo' : 'travelBack';
        const label = kind === 'to' ? t('calendar:form.travelTo') : t('calendar:form.travelBack');

        if (minutes === null) {
            return (
                <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    className="w-full justify-start"
                    onClick={() => setFormData((prev) => ({ ...prev, [field]: NEW_EVENT_TRAVEL_MINUTES }))}
                >
                    <Plus className="mr-2 h-5 w-5" aria-hidden="true" />
                    {kind === 'to' ? t('calendar:form.addTravelTo') : t('calendar:form.addTravelBack')}
                </Button>
            );
        }

        const startClock = formData.startTime || '00:00';
        const endClock = formData.endTime || startClock;
        const timeText = kind === 'to'
            ? t('calendar:form.travelToTime', { time: clockAt(formData.date, shiftClock(startClock, -minutes)) })
            : t('calendar:form.travelBackTime', { time: clockAt(formData.date, shiftClock(endClock, minutes)) });
        const driverId = `event-driver-${kind}`;
        const setDriver = (value: string) => {
            if (kind === 'to') setDriverTo(value);
            else setFormData((prev) => ({ ...prev, driverBack: value, driverBackEdited: true }));
        };

        return (
            <div className="space-y-3 rounded-input border border-border bg-surface-2/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-body font-medium text-foreground">
                        {label}
                        <span className="block text-body font-normal text-muted-foreground">{timeText}</span>
                    </p>
                    <Button
                        type="button"
                        variant="ghost"
                        size="lg"
                        onClick={() => setFormData((prev) => ({ ...prev, [field]: null }))}
                    >
                        <X className="mr-2 h-5 w-5" aria-hidden="true" />
                        {kind === 'to' ? t('calendar:form.removeTravelTo') : t('calendar:form.removeTravelBack')}
                    </Button>
                </div>
                <div className="flex items-center gap-3" role="group" aria-label={label}>
                    <Button
                        type="button"
                        variant="secondary"
                        size="lg"
                        className="w-12 px-0"
                        aria-label={t('calendar:form.travelLess')}
                        disabled={minutes <= TRAVEL_MIN_MINUTES}
                        onClick={() => setFormData((prev) => ({ ...prev, [field]: stepTravel(minutes, -1) }))}
                    >
                        <Minus className="h-5 w-5" aria-hidden="true" />
                    </Button>
                    <span className="min-w-[8rem] text-center text-body font-semibold tabular-nums text-foreground" aria-live="polite">
                        {t('calendar:form.travelMinutes', { count: minutes })}
                    </span>
                    <Button
                        type="button"
                        variant="secondary"
                        size="lg"
                        className="w-12 px-0"
                        aria-label={t('calendar:form.travelMore')}
                        disabled={minutes >= TRAVEL_MAX_MINUTES}
                        onClick={() => setFormData((prev) => ({ ...prev, [field]: stepTravel(minutes, 1) }))}
                    >
                        <Plus className="h-5 w-5" aria-hidden="true" />
                    </Button>
                </div>
                <div>
                    <label htmlFor={driverId} className="mb-1.5 block text-label text-foreground">
                        {t('calendar:form.driver')}
                    </label>
                    <PersonCombobox
                        id={driverId}
                        value={kind === 'to' ? formData.driverTo : formData.driverBack}
                        onChange={setDriver}
                        onPick={setDriver}
                        options={personSuggestions}
                        placeholder={t('calendar:form.personPlaceholder')}
                    />
                </div>
                {kind === 'back' && !formData.endTime && (
                    <p className="text-body text-muted-foreground">{t('calendar:form.travelBackNoEnd')}</p>
                )}
            </div>
        );
    };

    // ── Fork: Ansichten Tag und Woche ─────────────────────────────────────────
    const viewChoices: { key: CalendarView; label: string; icon: typeof CalendarDays }[] = [
        { key: 'day', label: t('calendar:view.day'), icon: CalendarCheck },
        { key: 'week', label: t('calendar:view.week'), icon: CalendarRange },
        { key: 'month', label: t('calendar:view.month'), icon: CalendarDays },
        { key: 'list', label: t('calendar:view.list'), icon: List },
    ];

    const stepPeriod = (direction: 1 | -1) => {
        setCurrentDate((prev) => {
            if (view === 'day') return addDays(prev, direction);
            if (view === 'week') return addWeeks(prev, direction);
            return direction === 1 ? addMonths(prev, 1) : subMonths(prev, 1);
        });
    };

    const navLabels = view === 'day'
        ? { prev: t('calendar:prevDay'), next: t('calendar:nextDay') }
        : view === 'week'
            ? { prev: t('calendar:prevWeek'), next: t('calendar:nextWeek') }
            : { prev: t('calendar:prevMonth'), next: t('calendar:nextMonth') };

    const periodTitle = view === 'day'
        ? format(currentDate, longDate(true), { locale: dateLocale() })
        : view === 'week'
            ? weekRangeLabel(weekStartDate, weekEndDate, i18n.language)
            : format(currentDate, 'MMMM yyyy', { locale: dateLocale() });

    const openDay = (day: Date) => {
        setCurrentDate(day);
        setView('day');
    };

    /** Woche: ein Feld pro Tag (Handy untereinander, ab Tablet nebeneinander). Tipp auf den Tag öffnet die Tagesansicht. */
    const renderWeekView = () => (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-7 md:gap-2">
            {weekDates.map((day, index) => {
                const key = format(day, 'yyyy-MM-dd');
                const dayOccurrences = [...(occurrencesByDay.get(key) ?? [])]
                    .sort((a, b) => a.start_time.localeCompare(b.start_time));
                const today = isToday(day);
                return (
                    <section
                        key={key}
                        className={cn('flex flex-col rounded-input border bg-card', today ? 'border-primary' : 'border-border')}
                    >
                        <button
                            type="button"
                            onClick={() => openDay(day)}
                            className="flex min-h-[48px] w-full items-center gap-2 rounded-t-input px-3 py-2 text-left transition-colors duration-fast hover:bg-surface-2/60"
                        >
                            <span className={cn('text-body font-semibold', today ? 'text-primary' : 'text-foreground')}>
                                {weekDays[index]}
                            </span>
                            <span
                                className={cn(
                                    'flex h-8 min-w-[2rem] items-center justify-center rounded-full px-1 text-body font-semibold tabular-nums',
                                    today ? 'bg-primary text-primary-foreground' : 'text-foreground'
                                )}
                            >
                                {format(day, 'd')}
                            </span>
                            <span className="sr-only">
                                {format(day, longDate(false), { locale: dateLocale() })}, {t('calendar:week.openDay')}
                            </span>
                        </button>
                        <div className="flex-1 space-y-1.5 px-2 pb-2">
                            {dayOccurrences.length === 0 ? (
                                <p className="px-1 py-1 text-body text-muted-foreground">{t('calendar:week.noEvents')}</p>
                            ) : (
                                dayOccurrences.map((occ) => (
                                    <button
                                        type="button"
                                        key={`${occ.id}-${occ.occurrence_date}-${occ.start_time}`}
                                        onClick={() => setSelected(occ)}
                                        className={cn(
                                            'block min-h-[48px] w-full rounded-input px-2 py-1.5 text-left transition-colors duration-fast hover:opacity-80',
                                            CATEGORY_CHIP[occ.category]
                                        )}
                                    >
                                        <span className="flex items-center gap-1.5 text-caption font-medium tabular-nums text-foreground">
                                            <CategoryDot category={occ.category} />
                                            {occurrenceTimeRange(occ)}
                                        </span>
                                        <span className="block text-body font-medium text-foreground">{occ.title}</span>
                                        {occ.category === 'standby' && participantNames(occ).map((name) => (
                                            <span key={name} className="block text-body font-semibold text-foreground">{name}</span>
                                        ))}
                                        {travelLines(occ).length > 0 ? (
                                            travelWithoutDriver(occ) ? (
                                                <span className="mt-1 flex items-center gap-1.5 rounded-input border border-danger/40 bg-danger/10 px-1.5 py-0.5 text-caption font-medium text-danger">
                                                    <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                                                    {t('calendar:week.withTravel')}
                                                    <span className="sr-only">, {t('calendar:week.noDriver')}</span>
                                                </span>
                                            ) : (
                                                <span className="mt-1 flex items-center gap-1.5 text-caption text-muted-foreground">
                                                    <Car className="h-4 w-4 shrink-0" aria-hidden="true" />
                                                    {t('calendar:week.withTravel')}
                                                </span>
                                            )
                                        ) : null}
                                        {companionMissing(occ) && (
                                            <span className="mt-1 flex items-center gap-1.5 rounded-input border border-danger/40 bg-danger/10 px-1.5 py-0.5 text-caption font-medium text-danger">
                                                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                                                {t('calendar:week.noCompanion')}
                                            </span>
                                        )}
                                    </button>
                                ))
                            )}
                        </div>
                    </section>
                );
            })}
        </div>
    );

    /** Tag: Terminkarten wie in der Liste, ohne leere Uhrzeiten. */
    const renderDayView = () => {
        const key = format(currentDate, 'yyyy-MM-dd');
        const dayOccurrences = [...(occurrencesByDay.get(key) ?? [])]
            .sort((a, b) => a.start_time.localeCompare(b.start_time));
        if (dayOccurrences.length === 0) {
            return (
                <div className="rounded-card border border-dashed border-border-strong px-6 py-6 text-center">
                    <p className="text-body text-muted-foreground">{t('calendar:day.empty')}</p>
                    {canCreate && (
                        <Button variant="secondary" size="lg" className="mt-4" onClick={() => openCreate(currentDate)}>
                            <Plus className="mr-2 h-5 w-5" aria-hidden="true" />
                            {t('calendar:newEvent')}
                        </Button>
                    )}
                </div>
            );
        }
        return (
            <div className="divide-y divide-border overflow-hidden rounded-card border border-border bg-card">
                {dayOccurrences.map(renderEventCard)}
            </div>
        );
    };

    if (loading && occurrences.length === 0) {
        return (
            <div className="flex h-full min-h-[50vh] items-center justify-center">
                <div className="flex flex-col items-center gap-4">
                    <div className="spinner-brand" />
                    <p className="font-medium text-muted-foreground animate-pulse">{t('calendar:loading')}</p>
                </div>
            </div>
        );
    }

    const recipientName = activeCircle?.recipient_first_name || activeCircle?.name || '';

    return (
        <div className="mx-auto max-w-6xl space-y-6">
            {error && !dialogOpen && !selected && !moveTarget ? (
                <div className="rounded-input border border-danger/30 bg-danger/10 px-4 py-3 text-caption text-danger">
                    {error}
                </div>
            ) : null}

            {/* Header */}
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                <div>
                    <h1 className="mb-1 text-h1">{t('calendar:title')}</h1>
                    <p className="text-body text-muted-foreground">
                        {recipientName ? t('calendar:subtitle', { name: recipientName }) : t('calendar:subtitleNoName')}
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <div className="flex flex-wrap overflow-hidden rounded-input border border-border" role="group" aria-label={t('calendar:view.label')}>
                        {viewChoices.map((choice, index) => {
                            const Icon = choice.icon;
                            return (
                                <button
                                    key={choice.key}
                                    type="button"
                                    onClick={() => setView(choice.key)}
                                    aria-pressed={view === choice.key}
                                    className={cn(
                                        'flex min-h-[48px] items-center gap-2 px-3 text-body font-medium transition-colors duration-fast',
                                        index > 0 && 'border-l border-border',
                                        view === choice.key ? 'bg-primary-soft text-primary' : 'bg-surface text-muted-foreground hover:text-foreground'
                                    )}
                                >
                                    <Icon className="h-5 w-5" aria-hidden="true" />
                                    {choice.label}
                                </button>
                            );
                        })}
                    </div>
                    {canCreate && (
                        <Button size="lg" onClick={() => openCreate(view === 'day' ? currentDate : undefined)}>
                            <Plus className="mr-2 h-5 w-5" aria-hidden="true" />
                            {t('calendar:newEvent')}
                        </Button>
                    )}
                </div>
            </div>

            {/* Month navigation */}
            <Card>
                <CardContent className="p-4 md:p-6">
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-h2 font-semibold capitalize">
                            {periodTitle}
                        </h2>
                        <div className="flex gap-2">
                            <Button
                                variant="secondary"
                                size="icon"
                                className="h-12 w-12"
                                aria-label={navLabels.prev}
                                onClick={() => stepPeriod(-1)}
                            >
                                <ChevronLeft className="h-5 w-5" aria-hidden="true" />
                            </Button>
                            <Button variant="secondary" size="lg" onClick={() => setCurrentDate(new Date())}>
                                {t('common:actions.today')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="icon"
                                className="h-12 w-12"
                                aria-label={navLabels.next}
                                onClick={() => stepPeriod(1)}
                            >
                                <ChevronRight className="h-5 w-5" aria-hidden="true" />
                            </Button>
                        </div>
                    </div>

                    {view === 'day' ? renderDayView() : view === 'week' ? renderWeekView() : view === 'month' ? (
                        <div className="grid grid-cols-7 gap-1.5">
                            {weekDays.map((day) => (
                                <div key={day} className="py-2 text-center text-body font-semibold text-muted-foreground">
                                    {day}
                                </div>
                            ))}
                            {calendarDays.map((day) => {
                                const key = format(day, 'yyyy-MM-dd');
                                const dayOccurrences = occurrencesByDay.get(key) ?? [];
                                const inMonth = isSameMonth(day, currentDate);
                                const today = isToday(day);

                                return (
                                    <div
                                        key={key}
                                        onClick={() => openDay(day)}
                                        className={cn(
                                            'min-h-[92px] cursor-pointer rounded-input border p-1.5 transition-colors duration-fast hover:bg-surface-2/60',
                                            inMonth ? 'bg-card' : 'bg-surface-2/60 opacity-60',
                                            today ? 'border-primary' : 'border-border'
                                        )}
                                    >
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openDay(day);
                                            }}
                                            className={cn(
                                                'mb-1 flex h-8 min-w-[2rem] items-center justify-center rounded-full px-1 text-body font-semibold tabular-nums',
                                                today ? 'bg-primary text-primary-foreground' : inMonth ? 'text-foreground' : 'text-muted-foreground'
                                            )}
                                        >
                                            {format(day, 'd')}
                                            <span className="sr-only">
                                                {format(day, longDate(false), { locale: dateLocale() })}, {t('calendar:week.openDay')}
                                            </span>
                                        </button>
                                        <div className="space-y-1">
                                            {dayOccurrences.slice(0, 3).map((occ) => (
                                                <button
                                                    type="button"
                                                    key={`${occ.id}-${occ.occurrence_date}-${occ.start_time}`}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        setSelected(occ);
                                                    }}
                                                    title={isMovedOccurrence(occ) ? t('calendar:occurrence.movedBadge') : undefined}
                                                    className={cn(
                                                        'flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-caption text-foreground transition-colors duration-fast hover:opacity-80',
                                                        CATEGORY_CHIP[occ.category],
                                                        hasOpenIssue(occ) && 'border border-danger/40'
                                                    )}
                                                >
                                                    <CategoryDot category={occ.category} />
                                                    {isMovedOccurrence(occ) && (
                                                        <CalendarClock className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                                    )}
                                                    {hasOpenIssue(occ) && (
                                                        <AlertCircle
                                                            className="h-4 w-4 shrink-0 text-danger"
                                                            aria-label={[
                                                                travelWithoutDriver(occ) ? t('calendar:week.noDriver') : null,
                                                                companionMissing(occ) ? t('calendar:week.noCompanion') : null,
                                                            ].filter(Boolean).join(', ')}
                                                        />
                                                    )}
                                                    <span className="truncate">
                                                        {!occ.all_day && <><span className="font-medium tabular-nums">{formatClock(occ.start_time)}</span>{' '}</>}
                                                        {occ.title}
                                                        {occ.category === 'standby' && participantNames(occ).length > 0 && `: ${participantNames(occ).join(', ')}`}
                                                    </span>
                                                </button>
                                            ))}
                                            {dayOccurrences.length > 3 && (
                                                <p className="text-center text-caption text-muted-foreground">
                                                    {t('calendar:moreCount', { count: dayOccurrences.length - 3 })}
                                                </p>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="space-y-5">
                            {listDays.length === 0 ? (
                                <div className="rounded-card border border-dashed border-border-strong px-6 py-10 text-center">
                                    <p className="text-body text-muted-foreground">{t('calendar:emptyMonth')}</p>
                                    {canCreate && (
                                        <Button variant="secondary" size="lg" className="mt-4" onClick={() => openCreate()}>
                                            <Plus className="mr-2 h-5 w-5" aria-hidden="true" />
                                            {t('calendar:newEvent')}
                                        </Button>
                                    )}
                                </div>
                            ) : (
                                listDays.map((dayKey) => {
                                    const day = parseISO(dayKey);
                                    return (
                                        <section key={dayKey}>
                                            <h3
                                                className={cn(
                                                    'mb-2 text-body font-semibold capitalize',
                                                    isToday(day) ? 'text-primary' : 'text-muted-foreground'
                                                )}
                                            >
                                                {format(day, longDate(false), { locale: dateLocale() })}
                                                {isToday(day) ? ` (${t('common:actions.today').toLowerCase()})` : ''}
                                            </h3>
                                            <div className="divide-y divide-border overflow-hidden rounded-card border border-border bg-card">
                                                {[...(occurrencesByDay.get(dayKey) ?? [])]
                                                    .sort((x, y) => x.start_time.localeCompare(y.start_time))
                                                    .map(renderEventCard)}
                                            </div>
                                        </section>
                                    );
                                })
                            )}
                        </div>
                    )}

                    {/* Legend */}
                    <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-4">
                        {CATEGORIES.map((category) => (
                            <span key={category} className="flex items-center gap-2 text-caption text-muted-foreground">
                                <CategoryDot category={category} />
                                {t(`calendar:categories.${category}`)}
                            </span>
                        ))}
                    </div>
                </CardContent>
            </Card>

            {/* Discreet iCal feed section (nicht fuer die betreute Person: kein Export) */}
            {myRole !== 'recipient' && (
            <section className="rounded-card border border-border bg-surface-2/40 p-4">
                <div className="flex items-start gap-3">
                    <CalendarPlus className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                        <h2 className="text-body font-semibold text-foreground">{t('calendar:feed.title')}</h2>
                        <p className="mt-0.5 text-caption text-muted-foreground">{t('calendar:feed.description')}</p>

                        {feedToken ? (
                            <div className="mt-3 space-y-2">
                                <div className="flex items-center gap-2">
                                    <input
                                        readOnly
                                        value={feedUrl}
                                        onFocus={(e) => e.target.select()}
                                        aria-label={t('calendar:feed.linkLabel')}
                                        className="min-h-[48px] min-w-0 flex-1 rounded-input border border-input bg-surface px-3 py-2 text-caption text-foreground"
                                    />
                                    <Button variant="secondary" size="icon" className="h-12 w-12" onClick={copyFeedUrl} aria-label={t('calendar:feed.copy')}>
                                        {feedCopied ? <Check className="h-5 w-5 text-success" /> : <Copy className="h-5 w-5" />}
                                    </Button>
                                </div>
                                <div className="flex flex-wrap items-center gap-3">
                                    <a
                                        href={feedWebcalUrl}
                                        className="flex min-h-[48px] items-center text-caption font-medium text-primary underline underline-offset-4"
                                    >
                                        {t('calendar:feed.subscribe')}
                                    </a>
                                    <button
                                        type="button"
                                        onClick={generateFeedToken}
                                        disabled={feedBusy}
                                        className="flex min-h-[48px] items-center gap-2 text-caption text-muted-foreground hover:text-foreground disabled:opacity-50"
                                    >
                                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                                        {t('calendar:feed.regenerate')}
                                    </button>
                                </div>
                                <p className="text-caption text-muted-foreground">{t('calendar:feed.privateNote')}</p>
                            </div>
                        ) : (
                            <Button variant="secondary" size="lg" className="mt-3" onClick={generateFeedToken} disabled={feedBusy}>
                                {t('calendar:feed.generate')}
                            </Button>
                        )}
                    </div>
                </div>
            </section>
            )}

            {/* Detail dialog (read-only view, actions when allowed) */}
            <Dialog
                open={selected !== null}
                onOpenChange={(open) => { if (!open) setSelected(null); }}
                title={selected?.title ?? ''}
                description={selected ? t(`calendar:categories.${selected.category}`) : undefined}
            >
                {selected && (
                    <div className="space-y-4">
                        {error && (
                            <div className="rounded-input border border-danger/30 bg-danger/10 px-3 py-2 text-body text-danger">
                                {error}
                            </div>
                        )}
                        {consultationsOn && selected.consultation_id && (
                            <Button size="lg" className="w-full" onClick={() => navigate(`/consultations/${selected.consultation_id}`)}>
                                <Stethoscope className="mr-2 h-5 w-5" aria-hidden="true" />
                                {t('calendar:consultation.open')}
                            </Button>
                        )}
                        {consultationsOn && !selected.all_day && !selected.consultation_id && canWriteContent && !selected.is_recurring
                            && (selected.category === 'doctor' || selected.category === 'medical') && (
                            <Button variant="secondary" size="lg" className="w-full" disabled={linking} onClick={() => void prepareConsultation(selected)}>
                                <Stethoscope className="mr-2 h-5 w-5" aria-hidden="true" />
                                {t('calendar:consultation.prepare')}
                            </Button>
                        )}
                        <div className="flex items-center gap-2 text-body text-foreground">
                            <CategoryDot category={selected.category} className="h-3 w-3" />
                            <span className="capitalize">
                                {format(parseISO(selected.start_time), longDate(true), { locale: dateLocale() })}
                            </span>
                        </div>
                        {allDayRange(selected) && (
                            <p className="text-body text-foreground">{allDayRange(selected)}</p>
                        )}
                        <div className="flex items-center gap-2 text-body text-muted-foreground">
                            <Clock className="h-5 w-5 shrink-0" aria-hidden="true" />
                            {occurrenceTimeRange(selected)}
                            {selected.is_recurring && (
                                <span className="flex items-center gap-1">
                                    <Repeat className="h-5 w-5" aria-hidden="true" />
                                    {t('calendar:recurring')}
                                </span>
                            )}
                        </div>
                        {isMovedOccurrence(selected) && (
                            <p className="rounded-input bg-info/10 px-3 py-2 text-caption text-foreground">
                                {t('calendar:occurrence.movedFrom', {
                                    date: format(parseISO(selected.occurrence_date), longDate(false), { locale: dateLocale() }),
                                })}
                            </p>
                        )}
                        {selected.location && (
                            <div className="flex items-center gap-2 text-body text-muted-foreground">
                                <MapPin className="h-5 w-5 shrink-0" aria-hidden="true" />
                                {selected.location}
                            </div>
                        )}
                        {participantNames(selected).length > 0 && (
                            <div className="flex items-start gap-2 text-body text-muted-foreground">
                                <Users className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                                <span className="flex flex-wrap gap-1.5">
                                    {(selected.members_data ?? []).map((member) => (
                                        <span
                                            key={member.id}
                                            className="inline-flex items-center gap-1.5 rounded-pill border border-border bg-surface-2 px-3 py-1 text-body text-foreground"
                                        >
                                            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: member.color }} />
                                            {member.name}
                                        </span>
                                    ))}
                                    {(selected.guests ?? []).map((name) => (
                                        <span
                                            key={`g-${name}`}
                                            className="inline-flex items-center rounded-pill border border-border bg-surface-2 px-3 py-1 text-body text-foreground"
                                        >
                                            {name}
                                        </span>
                                    ))}
                                </span>
                            </div>
                        )}
                        {renderTravel(selected)}
                        {renderTakeAlongAndCompanion(selected)}
                        {(selected.reminder_30min || selected.reminder_1hour) && (
                            <div className="flex items-center gap-2 text-body text-muted-foreground">
                                <Bell className="h-5 w-5 shrink-0" aria-hidden="true" />
                                {[
                                    selected.reminder_30min
                                        ? t(travelLines(selected).some((line) => line.key === 'to') ? 'calendar:form.reminder30Departure' : 'calendar:form.reminder30')
                                        : null,
                                    selected.reminder_1hour
                                        ? t(travelLines(selected).some((line) => line.key === 'to') ? 'calendar:form.reminder1hDeparture' : 'calendar:form.reminder1h')
                                        : null,
                                ].filter(Boolean).join(' · ')}
                            </div>
                        )}
                        {selected.notes && (
                            <p className="whitespace-pre-wrap rounded-input bg-surface-2/60 p-3 text-body text-foreground">
                                {selected.notes}
                            </p>
                        )}
                        {canManage(selected) && selected.is_recurring && (
                            <div className="border-t border-border pt-4">
                                <p className="mb-2 text-body font-semibold text-foreground">
                                    {t('calendar:occurrence.sectionTitle')}
                                </p>
                                <p className="mb-2 text-caption text-muted-foreground">
                                    {t('calendar:occurrence.sectionHint')}
                                </p>
                                <div className="flex flex-wrap gap-2">
                                    <Button
                                        variant="secondary"
                                        size="lg"
                                        disabled={occurrenceBusy}
                                        onClick={() => openMove(selected)}
                                    >
                                        <CalendarClock className="mr-2 h-5 w-5" aria-hidden="true" />
                                        {t('calendar:occurrence.move')}
                                    </Button>
                                    <Button
                                        variant="secondary"
                                        size="lg"
                                        disabled={occurrenceBusy}
                                        onClick={() => void skipOccurrence(selected)}
                                    >
                                        <CalendarOff className="mr-2 h-5 w-5" aria-hidden="true" />
                                        {t('calendar:occurrence.skip')}
                                    </Button>
                                    {isMovedOccurrence(selected) && (
                                        <Button
                                            variant="ghost"
                                            size="lg"
                                            disabled={occurrenceBusy}
                                            onClick={() => void restoreOccurrence(selected)}
                                        >
                                            <Undo2 className="mr-2 h-5 w-5" aria-hidden="true" />
                                            {t('calendar:occurrence.restore')}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        )}
                        {canManage(selected) && (
                            <div className="border-t border-border pt-4">
                                {selected.is_recurring && (
                                    <p className="mb-2 text-body font-semibold text-foreground">
                                        {t('calendar:occurrence.seriesTitle')}
                                    </p>
                                )}
                                <div className="flex flex-wrap justify-end gap-2">
                                    <Button
                                        variant="ghost"
                                        size="lg"
                                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                                        onClick={() => void handleDelete(selected)}
                                    >
                                        <Trash2 className="mr-2 h-5 w-5" aria-hidden="true" />
                                        {t('common:actions.delete')}
                                    </Button>
                                    <Button variant="secondary" size="lg" onClick={() => openDuplicate(selected)}>
                                        <Copy className="mr-2 h-5 w-5" aria-hidden="true" />
                                        {t('calendar:duplicate')}
                                    </Button>
                                    <Button variant="secondary" size="lg" onClick={() => openEdit(selected)}>
                                        <Edit2 className="mr-2 h-5 w-5" aria-hidden="true" />
                                        {t('common:actions.edit')}
                                    </Button>
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </Dialog>

            {/* Deplacement d'une seule occurrence */}
            <Dialog
                open={moveTarget !== null}
                onOpenChange={(open) => {
                    if (!open) {
                        setMoveTarget(null);
                        setError('');
                    }
                }}
                title={t('calendar:occurrence.moveTitle')}
                description={moveTarget?.title}
            >
                {moveTarget && (
                    <form onSubmit={submitMove} className="space-y-4">
                        {error && (
                            <div id="move-form-error" role="alert" className="rounded-input border border-danger/30 bg-danger/10 px-3 py-2 text-caption text-danger">
                                {error}
                            </div>
                        )}
                        <p className="text-body text-muted-foreground">
                            {t(moveTarget.all_day ? 'calendar:occurrence.moveDescriptionAllDay' : 'calendar:occurrence.moveDescription')}
                        </p>
                        <div className="grid grid-cols-1 gap-3 rounded-input border border-border bg-surface-2/40 p-3 sm:grid-cols-2">
                            <DatePicker
                                label={t('calendar:form.date')}
                                value={moveDate}
                                min={format(subDays(parseISO(moveTarget.occurrence_date), MOVE_MAX_DAYS), 'yyyy-MM-dd')}
                                max={format(addDays(parseISO(moveTarget.occurrence_date), MOVE_MAX_DAYS), 'yyyy-MM-dd')}
                                onChange={setMoveDate}
                                invalid={error === t('calendar:errors.startRequired') && !moveDate}
                                describedBy={error === t('calendar:errors.startRequired') && !moveDate ? 'move-form-error' : undefined}
                            />
                            {!moveTarget.all_day && <DatePicker
                                label={t('calendar:form.startTime')}
                                type="time"
                                value={moveTime}
                                onChange={setMoveTime}
                                invalid={error === t('calendar:errors.startRequired') && !moveTime}
                                describedBy={error === t('calendar:errors.startRequired') && !moveTime ? 'move-form-error' : undefined}
                            />}
                        </div>
                        <p className="text-caption text-muted-foreground">
                            {t('calendar:occurrence.moveLimit', { days: MOVE_MAX_DAYS })}
                            {moveTarget.end_time && !moveTarget.all_day ? ` ${t('calendar:occurrence.keepsDuration')}` : ''}
                        </p>
                        <div className="flex justify-end gap-3 pt-2">
                            <Button type="button" variant="secondary" size="lg" onClick={() => setMoveTarget(null)}>
                                {t('common:actions.cancel')}
                            </Button>
                            <Button type="submit" size="lg" disabled={occurrenceBusy}>
                                {t('calendar:occurrence.moveConfirm')}
                            </Button>
                        </div>
                    </form>
                )}
            </Dialog>

            {/* Create / edit dialog */}
            <Dialog
                open={dialogOpen}
                onOpenChange={(open) => {
                    setDialogOpen(open);
                    if (!open) {
                        setEditingId(null);
                        setError('');
                    }
                }}
                title={editingId ? t('calendar:dialog.editTitle') : t('calendar:dialog.createTitle')}
                description={t('calendar:dialog.description')}
            >
                <form onSubmit={handleSubmit} className="space-y-4" noValidate>
                    <div role="alert" aria-live="assertive">
                        {error && (
                            <div id="event-form-error" className="rounded-input border border-danger/30 bg-danger/10 px-3 py-2 text-body text-danger">
                                {error}
                            </div>
                        )}
                    </div>
                    {editingId && editingRecurring && (
                        <p className="rounded-input bg-info/10 px-3 py-2 text-caption text-foreground">
                            {t('calendar:dialog.editRecurringHint')}
                        </p>
                    )}

                    {/* Angaben: Titel, Ort, Beginn */}
                    <FormSection id="event-section-basics" icon={ClipboardList} title={t('calendar:form.sectionBasics')}>
                        <Input
                            label={t('calendar:form.title')}
                            value={formData.title}
                            onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                            required
                            aria-invalid={error === t('calendar:errors.titleRequired') ? true : undefined}
                            aria-describedby={error === t('calendar:errors.titleRequired') ? 'event-form-error' : undefined}
                            placeholder={hint('title', 'calendar:form.titlePlaceholder')}
                        />
                        {fields.location && <Input
                            id="event-location"
                            label={t('calendar:form.location')}
                            value={formData.location}
                            onChange={(e) => setFormData({ ...formData, location: e.target.value })}
                            placeholder={hint('location', 'calendar:form.locationPlaceholder')}
                        />}
                        {/* Arzttermine brauchen eine Uhrzeit, Bereitschaft ist immer ganztägig. */}
                        {formData.category !== 'doctor' && !isStandby && (
                            <Switch
                                checked={formData.allDay}
                                onChange={(value) => {
                                    if (!value && formData.recurrence.freq) setShowMore(true);
                                    setFormData({ ...formData, allDay: value });
                                }}
                                label={t('calendar:allDay')}
                            />
                        )}
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <DatePicker
                                label={t('calendar:form.date')}
                                value={formData.date}
                                onChange={(value) => setFormData({ ...formData, date: value })}
                                invalid={Boolean(error) && !formData.date}
                                describedBy={error && !formData.date ? 'event-form-error' : undefined}
                            />
                            {allDay && (formData.recurrence.freq === '' || formData.recurrence.freq === 'DAILY') && (
                                <DatePicker
                                    label={t('calendar:form.lastDay')}
                                    value={formData.recurrence.until}
                                    min={formData.date}
                                    onChange={setLastDay}
                                    invalid={error === t('calendar:errors.untilBeforeStart')}
                                    describedBy={error === t('calendar:errors.untilBeforeStart') ? 'event-form-error' : undefined}
                                />
                            )}
                            {!allDay && <DatePicker
                                label={t('calendar:form.startTime')}
                                type="time"
                                value={formData.startTime}
                                onChange={(value) => setFormData({ ...formData, startTime: value })}
                                invalid={error === t('calendar:errors.startRequired') && !formData.startTime}
                                describedBy={error === t('calendar:errors.startRequired') && !formData.startTime ? 'event-form-error' : undefined}
                            />}
                        </div>
                        {allDay && (
                            <p className="text-body text-muted-foreground">
                                {t(isStandby ? 'calendar:form.standbyHint' : 'calendar:form.allDayHint')}
                            </p>
                        )}
                        <div role="status" aria-live="polite">
                            {conflicts.length > 0 && (
                                <div className="flex items-start gap-3 rounded-input border border-warning/50 bg-warning/10 px-3 py-3 text-body text-foreground">
                                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                                    <div className="min-w-0">
                                        <p className="font-medium">{t('calendar:form.conflictTitle')}</p>
                                        <ul className="mt-1 space-y-0.5">
                                            {conflicts.map((occ) => (
                                                <li key={`${occ.id}-${occ.occurrence_date}-${occ.start_time}`}>
                                                    <span className="tabular-nums">{occurrenceTimeRange(occ)}</span>: {occ.title}
                                                </li>
                                            ))}
                                        </ul>
                                        <p className="mt-1 text-muted-foreground">{t('calendar:form.conflictHint')}</p>
                                    </div>
                                </div>
                            )}
                        </div>
                    </FormSection>

                    {/* Kategorie: grosse Auswahl mit Text */}
                    <FormSection id="event-section-category" icon={Tag} title={t('calendar:form.category')}>
                        <div role="radiogroup" aria-labelledby="event-section-category-title" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                            {categoryChoices.map((category) => {
                                const active = formData.category === category;
                                return (
                                    <label
                                        key={category}
                                        className={cn(
                                            'flex min-h-[48px] cursor-pointer items-center gap-2.5 rounded-input border px-3 py-2 text-body transition-colors duration-fast',
                                            'focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-2',
                                            active ? 'border-primary bg-primary-soft font-medium text-foreground' : 'border-border bg-surface text-foreground hover:border-border-strong'
                                        )}
                                    >
                                        <input
                                            type="radio"
                                            name="event-category"
                                            value={category}
                                            checked={active}
                                            onChange={() => selectCategory(category)}
                                            className="sr-only"
                                        />
                                        <CategoryDot category={category} className="h-3 w-3" />
                                        {/* Kein Umbruch mitten im Wort (globales word-break hier aufheben). */}
                                        <span className="min-w-0 flex-1 [overflow-wrap:normal] [word-break:normal]">{t(`calendar:categories.${category}`)}</span>
                                        {active && <Check className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />}
                                    </label>
                                );
                            })}
                        </div>
                    </FormSection>

                    {/* Mitnehmen: freier Text, einklappbar */}
                    {fields.takeAlong && <FormSection
                        id="event-section-take-along"
                        icon={Backpack}
                        title={t('calendar:form.takeAlong')}
                        summary={formData.takeAlong.trim()}
                        open={showTakeAlong}
                        onToggle={() => setShowTakeAlong((v) => !v)}
                    >
                        <Textarea
                            aria-labelledby="event-section-take-along-title"
                            value={formData.takeAlong}
                            onChange={(e) => setFormData({ ...formData, takeAlong: e.target.value })}
                            placeholder={hint('takeAlong', 'calendar:form.takeAlongPlaceholder')}
                            rows={3}
                        />
                    </FormSection>}

                    {/* Teilnehmende: Kästchen „Jemand muss mitkommen“, rot solange niemand eingetragen ist */}
                    <FormSection
                        id="event-section-people"
                        icon={Users}
                        title={hint('peopleTitle', 'calendar:form.participants')}
                        // Bereitschaft geht nicht ohne Person, deshalb dort ohne Kästchen und immer offen.
                        {...(isStandby ? {} : {
                            checkLabel: t('calendar:form.needed'),
                            open: formData.companionNeeded,
                            onCheckedChange: (checked: boolean) => setFormData((prev) => ({ ...prev, companionNeeded: checked })),
                            alert: formData.member_ids.length === 0 && formData.guests.length === 0
                                ? hint('peopleMissing', 'calendar:form.companionMissing')
                                : undefined,
                        })}
                    >
                        <p className="text-body text-muted-foreground">{hint('people', 'calendar:form.companionNeeded')}</p>
                        {(formData.member_ids.length > 0 || formData.guests.length > 0) && (
                            <ul className="flex flex-wrap gap-2">
                                {formData.member_ids.map((id) => {
                                    const member = members.find((m) => m.id === id);
                                    if (!member) return null;
                                    return (
                                        <li key={`m-${id}`} className="inline-flex min-h-[48px] items-center gap-2 rounded-pill border border-border bg-surface-2 pl-3 pr-1 text-body text-foreground">
                                            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: member.color }} aria-hidden="true" />
                                            {member.name}
                                            <button
                                                type="button"
                                                onClick={() => removeMember(id)}
                                                aria-label={t('calendar:form.removePerson', { name: member.name })}
                                                className="flex h-12 w-12 items-center justify-center rounded-full text-muted-foreground hover:bg-surface hover:text-foreground"
                                            >
                                                <X className="h-5 w-5" aria-hidden="true" />
                                            </button>
                                        </li>
                                    );
                                })}
                                {formData.guests.map((name) => (
                                    <li key={`g-${name}`} className="inline-flex min-h-[48px] items-center gap-2 rounded-pill border border-border bg-surface-2 pl-3 pr-1 text-body text-foreground">
                                        {name}
                                        <button
                                            type="button"
                                            onClick={() => removeGuest(name)}
                                            aria-label={t('calendar:form.removePerson', { name })}
                                            className="flex h-12 w-12 items-center justify-center rounded-full text-muted-foreground hover:bg-surface hover:text-foreground"
                                        >
                                            <X className="h-5 w-5" aria-hidden="true" />
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <div>
                            <label htmlFor="event-person-input" className="sr-only">{t('calendar:form.personPlaceholder')}</label>
                            <div className="flex items-start gap-2">
                                <PersonCombobox
                                    id="event-person-input"
                                    value={personInput}
                                    onChange={setPersonInput}
                                    onPick={pickPerson}
                                    onEnter={addPerson}
                                    options={personSuggestions}
                                    exclude={selectedPersonNames}
                                    placeholder={t('calendar:form.personPlaceholder')}
                                />
                                <Button type="button" variant="secondary" size="lg" onClick={addPerson} disabled={!personInput.trim()}>
                                    <Plus className="mr-2 h-5 w-5" aria-hidden="true" />
                                    {t('calendar:form.addPerson')}
                                </Button>
                            </div>
                        </div>
                    </FormSection>

                    {/* Fahrt: Hin- und Rückfahrt, je einzeln entfernbar */}
                    {fields.travel && <FormSection
                        id="event-section-travel"
                        icon={Car}
                        title={t('calendar:form.travel')}
                        checkLabel={t('calendar:form.needed')}
                        open={formData.travelNeeded}
                        onCheckedChange={(checked) => setFormData((prev) => ({
                            ...prev,
                            travelNeeded: checked,
                            // Beim ersten Ankreuzen Hin- und Rückfahrt mit Standarddauer vorschlagen.
                            ...(checked && prev.travelTo === null && prev.travelBack === null
                                ? { travelTo: NEW_EVENT_TRAVEL_MINUTES, travelBack: NEW_EVENT_TRAVEL_MINUTES }
                                : {}),
                        }))}
                        alert={(formData.travelTo === null && formData.travelBack === null)
                            || (formData.travelTo !== null && !formData.driverTo.trim())
                            || (formData.travelBack !== null && !formData.driverBack.trim())
                            ? t('calendar:form.driverMissing')
                            : undefined}
                    >
                        {renderTravelRow('to')}
                        {renderTravelRow('back')}
                    </FormSection>}

                    {/* Weitere Angaben: Ende, Wiederholung, Erinnerungen, Notizen */}
                    <FormSection
                        id="event-section-more"
                        icon={SlidersHorizontal}
                        title={t('calendar:form.sectionMore')}
                        open={showMore}
                        onToggle={() => setShowMore((v) => !v)}
                    >
                        {!allDay && <DatePicker
                            label={t('calendar:form.endTime')}
                            type="time"
                            value={formData.endTime}
                            onChange={(value) => setFormData({ ...formData, endTime: value })}
                            invalid={error === t('calendar:errors.endAfterStart')}
                            describedBy={error === t('calendar:errors.endAfterStart') ? 'event-form-error' : undefined}
                        />}

                        {/* Simple recurrence */}
                        <div className="rounded-input border border-border bg-surface-2/40 p-3">
                            <label className="mb-1.5 block text-label text-foreground">
                                {t('calendar:form.repeat')}
                            </label>
                            <Select
                                value={formData.recurrence.freq}
                                onValueChange={(value) =>
                                    setFormData({
                                        ...formData,
                                        recurrence: { ...formData.recurrence, freq: value as RecurrenceForm['freq'] },
                                    })
                                }
                                options={[
                                    { value: '', label: t('calendar:form.repeatNone') },
                                    { value: 'DAILY', label: t('calendar:form.repeatDaily') },
                                    { value: 'WEEKLY', label: t('calendar:form.repeatWeekly') },
                                    { value: 'MONTHLY', label: t('calendar:form.repeatMonthly') },
                                ]}
                            />
                            {formData.recurrence.freq === 'WEEKLY' && (
                                <div className="mt-3">
                                    <p className="mb-1.5 text-caption text-muted-foreground">{t('calendar:form.repeatDays')}</p>
                                    <div className="flex flex-wrap gap-1.5">
                                        {orderedIsoDays(weekStart).map((isoDay) => {
                                            const index = isoDay - 1;
                                            const code = RRULE_DAY_CODES[index];
                                            const active = formData.recurrence.byDays.includes(code);
                                            return (
                                                <button
                                                    type="button"
                                                    key={code}
                                                    onClick={() => toggleByDay(code)}
                                                    aria-pressed={active}
                                                    aria-label={(t('common:days', { returnObjects: true }) as string[])[index]}
                                                    className={cn(
                                                        'h-12 w-12 rounded-input border text-body font-medium transition-colors duration-fast',
                                                        active
                                                            ? 'border-primary bg-primary-soft text-primary'
                                                            : 'border-border bg-surface text-muted-foreground hover:border-border-strong'
                                                    )}
                                                >
                                                    {dayLetters[index]}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                            )}
                            {formData.recurrence.freq !== '' && (
                                <div className="mt-3">
                                    <DatePicker
                                        label={t('calendar:form.repeatUntil')}
                                        value={formData.recurrence.until}
                                        min={formData.date}
                                        onChange={(value) =>
                                            setFormData({
                                                ...formData,
                                                recurrence: { ...formData.recurrence, until: value },
                                            })
                                        }
                                    />
                                </div>
                            )}
                        </div>

                        {!allDay && <div>
                            <p className="mb-1 text-label text-foreground">{t('calendar:form.reminders')}</p>
                            <div className="flex flex-wrap gap-x-6">
                                <Switch
                                    checked={formData.reminder_30min}
                                    onChange={(value) => setFormData({ ...formData, reminder_30min: value })}
                                    label={t('calendar:form.reminder30')}
                                />
                                <Switch
                                    checked={formData.reminder_1hour}
                                    onChange={(value) => setFormData({ ...formData, reminder_1hour: value })}
                                    label={t('calendar:form.reminder1h')}
                                />
                            </div>
                        </div>}

                        <Textarea
                            label={t('calendar:form.notes')}
                            value={formData.notes}
                            onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                            placeholder={hint('notes', 'calendar:form.notesPlaceholder')}
                            rows={2}
                        />
                    </FormSection>

                    <div className="flex justify-end gap-3 pt-2">
                        <Button type="button" variant="secondary" size="lg" onClick={() => setDialogOpen(false)}>
                            {t('common:actions.cancel')}
                        </Button>
                        <Button type="submit" size="lg" disabled={saving}>
                            {editingId ? t('common:actions.save') : t('common:actions.create')}
                        </Button>
                    </div>
                </form>
            </Dialog>
        </div>
    );
};

export default Calendar;
