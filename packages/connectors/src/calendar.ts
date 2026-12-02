import { inRange, type SourceConnector, type SourceItem, type SourceRange } from "@pa-sense/core";

interface AgendaEvent { id: string; title: string; start: string; end?: string; allDay?: boolean; location?: string; notes?: string }
interface Todo { id: string; title: string; notes?: string; due?: string; done: boolean; createdAt: string; doneAt?: string }
export interface CalendarSource {
  events(range: { from: string; to: string }): AgendaEvent[];
  readEvent(id: string): AgendaEvent | undefined;
  todos(options?: { includeDone?: boolean }): Todo[];
  toInstant(value: string): string;
}

const day = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const byTime = (a: SourceItem, b: SourceItem) => Date.parse(b.at) - Date.parse(a.at);

export function createCalendarConnector(agenda: CalendarSource, now = Date.now): SourceConnector {
  function eventItem(event: AgendaEvent): SourceItem {
    return {
      ref: `calendar:${event.id}`, at: agenda.toInstant(event.start), kind: "event",
      title: event.title, text: [event.title, event.location, event.notes].filter(Boolean).join("\n"),
      meta: { start: event.start, end: event.end, allDay: !!event.allDay, location: event.location },
    };
  }

  function todoItem(todo: Todo): SourceItem {
    return {
      ref: `calendar:${todo.id}`, at: agenda.toInstant(todo.due ?? todo.createdAt), kind: "todo",
      title: todo.title, text: [todo.title, todo.done ? "已完成" : "未完成", todo.notes].filter(Boolean).join("\n"),
      meta: { due: todo.due, done: todo.done, doneAt: todo.doneAt },
    };
  }

  function days(range: SourceRange) {
    // A finite window is required to expand an unending recurring event.
    const start = range.from ?? iso((range.to ? Date.parse(range.to) : now()) - 30 * day);
    const end = range.to ?? iso((range.from ? Date.parse(range.from) : now()) + 90 * day);
    return [
      ...agenda.events({ from: start, to: end }).map(eventItem).filter(item => inRange(item.at, { from: start, to: end })),
      ...agenda.todos({ includeDone: true }).map(todoItem).filter(item => inRange(item.at, range)),
    ].sort(byTime);
  }

  return {
    id: "calendar", label: "日程和待办", capabilities: { push: false, days: true, search: true, read: true },
    start(sink) { sink.state({ status: "connected" }); },
    stop() {},
    days,
    search(query, range, limit) {
      const words = query.trim().toLowerCase().split(/\s+/u);
      return days(range).filter(item => words.every(word => item.text.toLowerCase().includes(word))).slice(0, limit);
    },
    read(ref, around = 0) {
      if (!ref.startsWith("calendar:")) return [];
      const id = ref.slice("calendar:".length);
      const event = /^e[1-9]\d*(?:@\d{4}-\d{2}-\d{2})?$/.test(id) ? agenda.readEvent(id) : undefined;
      const todo = /^t[1-9]\d*$/.test(id) ? agenda.todos({ includeDone: true }).find(t => t.id === id) : undefined;
      const item = event ? eventItem(event) : todo ? todoItem(todo) : undefined;
      if (!item || !around) return item ? [item] : [];
      const at = Date.parse(item.at);
      const nearby = days({ from: iso(at - 7 * day), to: iso(at + 7 * day) }).filter(other => other.ref !== ref);
      return [item, ...nearby.filter(other => Date.parse(other.at) < at).slice(0, around),
        ...nearby.filter(other => Date.parse(other.at) >= at).slice(-around)];
    },
  };
}
