import { useData, newId } from "../dataStore";
import { todayISO } from "../store";
import { peopleOf, ownerOf } from "../data/people";
import { toHomeZone, HOME_TZ } from "../data/tz";
import { addDays } from "../agenda";
import { EntityForm, type FieldDef } from "./EntityForm";
import type { CalEvent, Todo } from "../data/types";

export const EVENT_FIELDS: FieldDef[] = [
  { key: "title", label: "Title", placeholder: "Event name", required: true },
  { key: "date", label: "Date", type: "date", required: true },
  { key: "allDay", label: "All day", type: "checkbox", placeholder: "All-day event" },
  { key: "start", label: "Start time", type: "time", showIf: (f) => !f.allDay },
  { key: "end", label: "End time", type: "time", showIf: (f) => !f.allDay },
  { key: "location", label: "Location", placeholder: "Where" },
  { key: "prep", label: "Notes", type: "textarea", placeholder: "What to bring/wear, confirmation #s, details…" },
  { key: "people", label: "For (who it's about)", type: "people" },
  { key: "owner", label: "Responsible", type: "people" },
];

export const TODO_FIELDS: FieldDef[] = [
  { key: "title", label: "Task", placeholder: "What needs doing", required: true },
  { key: "detail", label: "Detail", type: "textarea" },
  { key: "due", label: "Due", type: "date" },
  {
    key: "priority",
    label: "Priority",
    type: "select",
    options: [
      { value: "normal", label: "Normal" },
      { value: "high", label: "High" },
    ],
  },
  { key: "people", label: "For (who it's about)", type: "people" },
  { key: "owner", label: "Responsible", type: "people" },
  { key: "done", label: "Done", type: "checkbox", placeholder: "Completed" },
];

export const newEventDraft = (): Partial<CalEvent> => ({
  id: newId("evt"),
  title: "",
  date: todayISO(),
  allDay: false,
  people: [],
  owner: [],
});

export const newTodoDraft = (): Partial<Todo> => ({
  id: newId("todo"),
  title: "",
  priority: "normal",
  done: false,
  people: [],
  owner: [],
});

/**
 * What an edit actually changed (plus the id): the server merges it into the item as it is now, so
 * a field this form never touched (checked off, or moved, by someone else while the form sat open)
 * isn't overwritten with what it was when the form opened. `together`: fields that only make sense
 * as a set (a time and its zone) all go when any of them changed.
 */
function changed(before: Record<string, any>, after: Record<string, any>, together: string[] = []): Record<string, any> {
  const norm = (x: unknown) => (x === "" || x == null ? null : x); // an empty field and a missing one are the same
  const differs = (k: string) => JSON.stringify(norm(before[k])) !== JSON.stringify(norm(after[k]));
  const set = together.some(differs);
  return Object.fromEntries(Object.keys(after).filter((k) => k === "id" || differs(k) || (set && together.includes(k))).map((k) => [k, after[k]]));
}

export function EventEditor({ event, onClose }: { event: Partial<CalEvent>; onClose: () => void }) {
  const { data, mutate } = useData();
  const exists = data.events.some((e) => e.id === event.id);
  // Present (and save) times in the home zone: a source-zone event (e.g. an
  // ET-stamped GCal mirror) is converted to PT for editing, and saving pins it
  // to PT explicitly — what the user types is what the family's calendar shows.
  const inHome =
    event.date && !event.allDay && event.start
      ? (() => {
          const t = toHomeZone(event as CalEvent);
          // endDate: "" (not undefined) so a same-day conversion CLEARS any old
          // cross-day endDate on save instead of being dropped by the merge.
          return { ...event, date: t.date, start: t.start, end: t.end, endDate: t.endDate ?? "", startTz: HOME_TZ, endTz: HOME_TZ };
        })()
      : event;
  const initial: Record<string, any> = { ...inHome, people: peopleOf(event), owner: ownerOf(event) };
  return (
    <EntityForm
      title={exists ? "Edit event" : "New event"}
      fields={EVENT_FIELDS}
      value={initial}
      onSave={(v) => {
        // All-day events carry no times ("" so the server merge clears old ones). A span keeps its
        // last day (a week-long break stays a week); only a timed event made all-day loses its end date.
        if (v.allDay) Object.assign(v, { start: "", end: "", ...(event.allDay ? {} : { endDate: "" }) });
        // An end time at or before the start is the next morning ("9:00 PM – 1:00 AM").
        else if (v.start && v.end && String(v.end) <= String(v.start) && !v.endDate) v.endDate = addDays(String(v.date), 1);
        mutate("events", "upsert", (exists ? changed(initial, v, ["date", "allDay", "start", "end", "endDate", "startTz", "endTz"]) : v) as any);
        onClose();
      }}
      onDelete={exists ? () => { mutate("events", "delete", event as any); onClose(); } : undefined}
      onClose={onClose}
    />
  );
}

export function TodoEditor({ todo, onClose }: { todo: Partial<Todo>; onClose: () => void }) {
  const { data, mutate } = useData();
  const exists = data.todos.some((t) => t.id === todo.id);
  const initial: Record<string, any> = { ...todo, people: peopleOf(todo), owner: ownerOf(todo) };
  return (
    <EntityForm
      title={exists ? "Edit to-do" : "New to-do"}
      fields={TODO_FIELDS}
      value={initial}
      onSave={(v) => {
        mutate("todos", "upsert", (exists ? changed(initial, v) : v) as any);
        onClose();
      }}
      onDelete={exists ? () => { mutate("todos", "delete", todo as any); onClose(); } : undefined}
      onClose={onClose}
    />
  );
}
