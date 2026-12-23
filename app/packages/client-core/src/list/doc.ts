import * as Y from 'yjs';
import type { Readable } from '../readable.js';
import { localDateString } from '../views/dates.js';
import { isDateString, ListError, type Item, type ListSnapshot } from './item.js';
import { firstDue, formatRule, moveReminder, nextDue, parseRule, type Rule } from './repeat.js';

export interface ListDocOptions {
  /** Item id generator; a test seam. Default: `crypto.randomUUID()`. */
  newId?: () => string;
  /** Today's date on this device; a test seam. Default: the local date. */
  today?: () => string;
}

export interface AddOptions {
  /** Position among the visible items. Default: the end. */
  index?: number;
}

export interface AddTaskOptions extends AddOptions {
  due?: string;
  remindAt?: number;
  assignee?: string;
  body?: string;
  /** A repeat rule (`repeat.ts`); see `setRepeat`. */
  repeat?: string;
}

/** What ticking a task did: its `done` now, and for a repeating task the date it moved on to (it stays not done). */
export interface Ticked {
  done: boolean;
  next?: string;
}

/**
 * The document format this app reads and writes. A document whose
 * `meta.minReader` is higher can't be edited safely here: it is shown
 * read-only. `minReader` goes up only with a breaking change (one an older
 * app's edits would corrupt), never for a new field or block type, which
 * older apps keep as they are. A document without it counts as 1.
 */
export const DOC_SCHEMA = 1;

/**
 * The most characters a text field takes, and one edit adds. One insertion can't be split over updates (`split.ts`),
 * and this many of the widest characters still fit one frame (Sync §6). The UI keeps a whole field within it; here
 * only what an edit adds is refused, so joining two notes never fails halfway.
 */
export const MAX_TEXT = 100_000;

/** Why a list can't be edited here: a newer document format (`doc`) or a log entry a newer app made (`log`). */
export type UpdateNeeded = 'doc' | 'log';

/**
 * The list document: typed operations over one Yjs doc.
 *
 * ```text
 * meta:   Y.Map                   // minReader?: the lowest DOC_SCHEMA that may edit it
 * name:   Y.Text
 * order:  Y.Array<item_id>
 * items:  Y.Map<item_id, Y.Map>   // type, title, body?, done, due?, remind_at?, assignee?, repeat?
 * people: Y.Map<key, string>      // names, by a member's identity_sign_pub (base64url)
 * ```
 *
 * The UI never touches Yjs; this class is the only code that does. `title`
 * and `body` are `Y.Text`, written as a diff, so concurrent edits to one
 * note's text merge; other fields are last-writer-wins. `order` has no native move, so a move is
 * delete + insert and two concurrent moves of one item can leave its id in
 * `order` twice; reads therefore skip repeats (first wins), skip ids with no
 * item, and append items missing from `order`, so replicas always agree.
 */
export class ListDoc {
  readonly doc: Y.Doc;
  private readonly nameText: Y.Text;
  private readonly order: Y.Array<string>;
  private readonly itemMap: Y.Map<Y.Map<unknown>>;
  /** Personal orders of computed views, by view name: item ids. Only the Inbox uses it (it's private). */
  private readonly views: Y.Map<string[]>;
  /** What the people in the list are called, by member id. Any member may set any name. */
  private readonly peopleMap: Y.Map<string>;
  private readonly meta: Y.Map<unknown>;
  private newerLog = false;
  private refusedForRoom = false;
  private lostByServer = false;
  private stuckHere = false;
  private readonly lockListeners = new Set<() => void>();
  private readonly newId: () => string;
  private readonly today: () => string;

  constructor(doc: Y.Doc = new Y.Doc(), opts: ListDocOptions = {}) {
    this.doc = doc;
    this.nameText = doc.getText('name');
    this.order = doc.getArray<string>('order');
    this.itemMap = doc.getMap<Y.Map<unknown>>('items');
    this.views = doc.getMap<string[]>('views');
    this.peopleMap = doc.getMap<string>('people');
    this.meta = doc.getMap('meta');
    this.newId = opts.newId ?? (() => crypto.randomUUID());
    this.today = opts.today ?? (() => localDateString(new Date()));
  }

  // --- reading ---------------------------------------------------------

  /**
   * Set when this app is too old for the list; then every write below is a
   * no-op (`false`, or `''` for a new item's id) and remote changes still
   * apply, so nothing is lost.
   */
  get updateNeeded(): UpdateNeeded | undefined {
    const min = this.meta.get('minReader');
    if (typeof min === 'number' && min > DOC_SCHEMA) return 'doc';
    return this.newerLog ? 'log' : undefined;
  }

  /**
   * The server refused the list for the account's list limit (`list_limit`): it stays on this device read-only until
   * there is room and the server takes it.
   */
  get noRoom(): boolean {
    return this.refusedForRoom;
  }

  /** The server no longer has our list and nothing says we deleted it: read-only until the user keeps or deletes it. */
  get lost(): boolean {
    return this.lostByServer;
  }

  /** The server refused some changes made here, or has been unable to store them for a while: they are only on this device. */
  get unsynced(): boolean {
    return this.stuckHere;
  }

  setUnsynced(unsynced: boolean): void {
    if (this.stuckHere === unsynced) return;
    this.stuckHere = unsynced;
    for (const fn of [...this.lockListeners]) fn();
  }

  setLost(lost: boolean): void {
    if (this.lostByServer === lost) return;
    this.lostByServer = lost;
    for (const fn of [...this.lockListeners]) fn();
  }

  setNoRoom(locked: boolean): void {
    if (this.refusedForRoom === locked) return;
    this.refusedForRoom = locked;
    for (const fn of [...this.lockListeners]) fn();
  }

  /** No write lands: the app is too old for the list, the list is waiting for room, or the server lost it. */
  private get readOnly(): boolean {
    return this.updateNeeded !== undefined || this.refusedForRoom || this.lostByServer;
  }

  /** The list's log has an entry a newer app made (E2EE §4.5): it stays read-only until this app updates. */
  setNewerLog(): void {
    if (this.newerLog) return;
    this.newerLog = true;
    for (const fn of [...this.lockListeners]) fn();
  }

  get name(): string {
    return this.nameText.toString();
  }

  /** Visible items in order. */
  items(): Item[] {
    return this.visibleIds().map((id) => readItem(id, this.itemMap.get(id)!));
  }

  item(id: string): Item | undefined {
    const m = this.itemMap.get(id);
    return m === undefined ? undefined : readItem(id, m);
  }

  has(id: string): boolean {
    return this.itemMap.has(id);
  }

  /** The order the user dragged a computed view (Today, My tasks) into: item ids, first first. */
  viewOrder(view: string): string[] {
    const v = this.views.get(view);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  }

  setViewOrder(view: string, ids: readonly string[]): void {
    if (this.readOnly) return;
    this.views.set(view, [...ids]);
  }

  /** Names by member id; a member without one isn't in it. Any member can write anything here, so each is cleaned (`cleanName`). */
  people(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.peopleMap) {
      const n = typeof v === 'string' ? cleanName(v) : '';
      if (n !== '') out[k] = n;
    }
    return out;
  }

  /** What the list holds for one member: `undefined` when nothing was ever written, empty when a name was cleared. */
  person(key: string): string | undefined {
    const v = this.peopleMap.get(key);
    return typeof v === 'string' ? cleanName(v) : undefined;
  }

  snapshot(listId: string): ListSnapshot {
    const update = this.updateNeeded;
    return {
      id: listId,
      name: this.name,
      items: this.items(),
      people: this.people(),
      ...(update ? { updateNeeded: update } : {}),
      ...(this.refusedForRoom ? { noRoom: true } : {}),
      ...(this.lostByServer ? { lost: true } : {}),
      ...(this.stuckHere ? { unsynced: true } : {}),
    };
  }

  /** Calls `fn` after every transaction that changed the list, local or remote. */
  subscribe(fn: () => void): () => void {
    const handler = (tr: Y.Transaction) => {
      if (tr.changed.size > 0) fn();
    };
    this.doc.on('afterTransaction', handler);
    this.lockListeners.add(fn);
    return () => {
      this.doc.off('afterTransaction', handler);
      this.lockListeners.delete(fn);
    };
  }

  readable(listId: string): Readable<ListSnapshot> {
    return {
      subscribe: (run) => {
        run(this.snapshot(listId));
        return this.subscribe(() => run(this.snapshot(listId)));
      },
    };
  }

  // --- writing ---------------------------------------------------------

  setName(name: string): void {
    if (this.readOnly) return;
    this.doc.transact(() => diffInto(this.nameText, name));
  }

  /**
   * Names a member (by id). An empty name clears it, and is kept as empty
   * rather than removed: a device that hasn't heard of the change fills in
   * a missing name, and would write the old one back.
   */
  setPerson(key: string, name: string): void {
    if (this.readOnly) return;
    this.peopleMap.set(key, cleanName(name));
  }

  addTask(title: string, opts: AddTaskOptions = {}): string {
    if (opts.due !== undefined) assertDate(opts.due);
    if (opts.remindAt !== undefined) assertReminder(opts.remindAt);
    const fields: Record<string, unknown> = { type: 'task', title, done: false };
    if (opts.body !== undefined) fields['body'] = opts.body;
    if (opts.due !== undefined) fields['due'] = opts.due;
    if (opts.remindAt !== undefined) fields['remind_at'] = opts.remindAt;
    if (opts.assignee !== undefined) fields['assignee'] = opts.assignee;
    if (opts.repeat !== undefined) Object.assign(fields, repeating(assertRule(opts.repeat), opts.due, opts.remindAt, this.today()));
    return this.create(fields, opts.index);
  }

  addNote(text: string, opts: AddOptions = {}): string {
    return this.create({ type: 'note', title: text }, opts.index);
  }

  /** Every mutator below returns false when the item no longer exists (e.g. removed by a sync). */
  setTitle(id: string, title: string): boolean {
    return this.edit(id, (m) => setText(m, 'title', title));
  }

  setBody(id: string, body: string | null): boolean {
    return this.edit(id, (m) => (body === null ? m.delete('body') : setText(m, 'body', body)));
  }

  /**
   * Tasks only. `done` omitted = toggle. Ticking a repeating task doesn't
   * make it done: its date moves on to the rule's next one after the old
   * date and today (`nextDue`), and its reminder with it, to the same time
   * of day on this device's clock. Two devices ticking it offline on the
   * same day write the same date. `false` if there is no such task.
   */
  toggleDone(id: string, done?: boolean): Ticked | false {
    let ticked: Ticked | false = false;
    this.editTask(id, (m) => {
      const now = m.get('done') === true;
      const want = done ?? !now;
      const rep = now ? undefined : repeatOf(m);
      if (want && rep !== undefined) {
        const next = nextDue(rep.rule, rep.due, this.today());
        m.set('due', next);
        const at = m.get('remind_at');
        if (typeof at === 'number') m.set('remind_at', moveReminder(at, next));
        ticked = { done: false, next };
        return;
      }
      if (want !== now) m.set('done', want);
      ticked = { done: want };
    });
    return ticked;
  }

  /** Tasks only. `null` clears the date, and with it the repeat: a repeating task always has a date. */
  setDue(id: string, due: string | null): boolean {
    if (due !== null) assertDate(due);
    return this.editTask(id, (m) => {
      if (due !== null) return m.set('due', due);
      m.delete('due');
      m.delete('repeat');
    });
  }

  /**
   * Tasks only. `null` stops the repeat; anything but a supported rule
   * (`repeat.ts`) throws. The date moves to the rule's first date on or
   * after it (today's, for a task without one), the reminder with it. A
   * monthly rule without a day gets the date's day, so a task on the 31st
   * stays on the month's last day instead of drifting to the 28th.
   */
  setRepeat(id: string, rule: string | null): boolean {
    const r = rule === null ? null : assertRule(rule);
    return this.editTask(id, (m) => {
      if (r === null) return m.delete('repeat');
      const due = m.get('due');
      const at = m.get('remind_at');
      const fields = repeating(r, typeof due === 'string' && isDateString(due) ? due : undefined, typeof at === 'number' ? at : undefined, this.today());
      for (const [k, v] of Object.entries(fields)) if (m.get(k) !== v) m.set(k, v);
    });
  }

  /** Tasks only. `null` clears the reminder. */
  setReminder(id: string, at: number | null): boolean {
    if (at !== null) assertReminder(at);
    return this.editTask(id, (m) => (at === null ? m.delete('remind_at') : m.set('remind_at', at)));
  }

  /** Tasks only. `null` unassigns. */
  assign(id: string, assignee: string | null): boolean {
    return this.editTask(id, (m) => (assignee === null ? m.delete('assignee') : m.set('assignee', assignee)));
  }

  /** Moves the item so it sits at `toIndex` among the visible items. */
  move(id: string, toIndex: number): boolean {
    if (this.readOnly || !this.itemMap.has(id)) return false;
    this.doc.transact(() => {
      this.deleteFromOrder(id);
      this.insertAt(id, toIndex);
    });
    return true;
  }

  remove(id: string): boolean {
    if (this.readOnly || !this.itemMap.has(id)) return false;
    this.doc.transact(() => {
      this.deleteFromOrder(id);
      this.itemMap.delete(id);
    });
    return true;
  }

  // --- moving between lists (see move.ts) ------------------------------

  /** Every field of an item, including ones this client does not know. */
  exportItem(id: string): Record<string, unknown> | undefined {
    return this.itemMap.get(id)?.toJSON() as Record<string, unknown> | undefined;
  }

  /** Inserts an item under an existing id. No-op (false) if the id is already here. */
  importItem(id: string, fields: Record<string, unknown>, index?: number): boolean {
    if (this.readOnly || this.itemMap.has(id)) return false;
    this.doc.transact(() => {
      this.itemMap.set(id, toYMap(fields));
      this.insertAt(id, index);
    });
    return true;
  }

  // --- internals --------------------------------------------------------

  private visibleIds(): string[] {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const id of this.order.toArray()) {
      if (!seen.has(id) && this.itemMap.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    const orphans = [...this.itemMap.keys()].filter((id) => !seen.has(id)).sort();
    return ids.concat(orphans);
  }

  private create(fields: Record<string, unknown>, index: number | undefined): string {
    if (this.readOnly) return '';
    for (const k of TEXT_FIELDS) if (typeof fields[k] === 'string') assertFits(fields[k].length);
    const id = this.newId();
    this.doc.transact(() => {
      this.itemMap.set(id, toYMap(fields));
      this.insertAt(id, index);
    });
    return id;
  }

  /** Puts `id` into `order` so it is at visible position `index` (default: the end). */
  private insertAt(id: string, index: number | undefined): void {
    const others = this.visibleIds().filter((v) => v !== id);
    if (index === undefined || index >= others.length) {
      this.order.push([id]);
      return;
    }
    const at = this.order.toArray().indexOf(others[Math.max(0, index)]!);
    if (at < 0) this.order.push([id]);
    else this.order.insert(at, [id]);
  }

  private deleteFromOrder(id: string): void {
    const arr = this.order.toArray();
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] === id) this.order.delete(i, 1);
  }

  private edit(id: string, fn: (m: Y.Map<unknown>) => void): boolean {
    const m = this.itemMap.get(id);
    if (m === undefined || this.readOnly) return false;
    this.doc.transact(() => fn(m));
    return true;
  }

  private editTask(id: string, fn: (m: Y.Map<unknown>) => void): boolean {
    if (this.itemMap.get(id)?.get('type') !== 'task') return false;
    return this.edit(id, fn);
  }
}

/**
 * A person's name as it is kept and shown: one line, without control or
 * text-direction characters, at most 60 characters. Nothing else checks a
 * name: the server never sees it, and another member's app may write
 * anything into a list or an invite.
 */
export function cleanName(name: string): string {
  return name
    .replace(/[\p{Cc}‪-‮⁦-⁩]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trimEnd();
}

const TEXT_FIELDS = new Set(['title', 'body']);

function toYMap(fields: Record<string, unknown>): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(fields)) m.set(k, TEXT_FIELDS.has(k) && typeof v === 'string' ? new Y.Text(v) : v);
  return m;
}

/** A text field as a string; documents written before `Y.Text` hold a plain string. */
function textOf(v: unknown): string | undefined {
  return v instanceof Y.Text ? v.toString() : typeof v === 'string' ? v : undefined;
}

/** Sets a text field to `value`; see `diffInto`. */
function setText(m: Y.Map<unknown>, key: string, value: string): void {
  const t = m.get(key);
  if (t instanceof Y.Text) diffInto(t, value);
  else {
    assertFits(value.length);
    m.set(key, new Y.Text(value));
  }
}

/** Changes `t` to `value` by replacing only the part between the common prefix and suffix. */
function diffInto(t: Y.Text, value: string): void {
  const old = t.toString();
  let start = 0;
  while (start < old.length && start < value.length && old[start] === value[start]) start++;
  let end = 0;
  while (end < old.length - start && end < value.length - start && old[old.length - 1 - end] === value[value.length - 1 - end]) end++;
  // Never split a surrogate pair.
  if (start > 0 && isHighSurrogate(old.charCodeAt(start - 1))) start--;
  if (end > 0 && isLowSurrogate(old.charCodeAt(old.length - end))) end--;
  assertFits(value.length - start - end);
  if (old.length - start - end > 0) t.delete(start, old.length - start - end);
  if (value.length - start - end > 0) t.insert(start, value.slice(start, value.length - end));
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

function readItem(id: string, m: Y.Map<unknown>): Item {
  const type = m.get('type');
  const title = textOf(m.get('title'));
  const body = textOf(m.get('body'));
  const due = m.get('due');
  const remindAt = m.get('remind_at');
  const assignee = m.get('assignee');
  const repeat = m.get('done') === true ? undefined : repeatOf(m);
  return {
    id,
    type: typeof type === 'string' ? type : 'note',
    title: typeof title === 'string' ? title : '',
    ...(typeof body === 'string' ? { body } : {}),
    done: m.get('done') === true,
    ...(typeof due === 'string' ? { due } : {}),
    ...(typeof remindAt === 'number' ? { remindAt } : {}),
    ...(typeof assignee === 'string' ? { assignee } : {}),
    ...(repeat === undefined ? {} : { repeat: formatRule(repeat.rule) }),
  };
}

/** A task's repeat as it counts: a supported rule on a task with a date. Anything else is no repeat. */
function repeatOf(m: Y.Map<unknown>): { rule: Rule; due: string } | undefined {
  if (m.get('type') !== 'task') return undefined;
  const due = m.get('due');
  const rule = parseRule(m.get('repeat'));
  return rule === null || typeof due !== 'string' || !isDateString(due) ? undefined : { rule, due };
}

/** The fields of a task given `rule`: the rule as written, and the date (and reminder) moved to its first date. */
function repeating(rule: Rule, due: string | undefined, remindAt: number | undefined, today: string): Record<string, unknown> {
  const from = due ?? today;
  const r: Rule = rule.freq === 'MONTHLY' && rule.byMonthDay === undefined ? { ...rule, byMonthDay: Number(from.slice(8)) } : rule;
  const first = firstDue(r, from);
  return {
    repeat: formatRule(r),
    due: first,
    ...(remindAt !== undefined && first !== due ? { remind_at: moveReminder(remindAt, first) } : {}),
  };
}

function assertRule(rule: string): Rule {
  const r = parseRule(rule);
  if (r === null) throw new ListError('invalid-repeat', `not a supported repeat rule: ${rule}`);
  return r;
}

function assertFits(added: number): void {
  if (added > MAX_TEXT) throw new ListError('too-long', `more than ${MAX_TEXT} characters`);
}

function assertDate(due: string): void {
  if (!isDateString(due)) throw new ListError('invalid-date', `not a YYYY-MM-DD date: ${due}`);
}

function assertReminder(at: number): void {
  if (!Number.isSafeInteger(at) || at < 0) throw new ListError('invalid-reminder', `not a Unix-ms instant: ${at}`);
}
