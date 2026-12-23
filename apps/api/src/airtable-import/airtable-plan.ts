import { planField } from './airtable-mapping';
import type { FieldPlan } from './airtable-mapping';
import type { AtBase, AtField, AtTable } from './airtable-types';

/**
 * Ticket #548 - the plan for ONE base, made from its schema alone (so the dry run and the real run read the same thing and cannot
 * disagree): which table becomes which database, what each field becomes, and which linked-record fields collapse into one relation.
 * Pure: no database, no network.
 *
 * LINKED RECORDS. Airtable stores a link as TWO fields, one on each table (the `inverseLinkFieldId` points at the other). StoryOS has one
 * relation with a field on each side, so the pair is collapsed into ONE relation and the data is read from one side only (the other side
 * is the same links). Cardinality comes from `prefersSingleRecordLink`: when exactly one side takes a single record, that side is the
 * "many" side of a one-to-many (each of its records has at most one parent); otherwise it is many-to-many (StoryOS has no one-to-one,
 * so a pair that is single on both sides is many-to-many and says so).
 */
export interface TablePlan {
  table: AtTable;
  primary: AtField;
  /** Every field except the primary one, with what it becomes (a dropped field is here too, with its reason). */
  fields: FieldPlan[];
}

export interface RelationSide {
  tableId: string;
  fieldId: string;
  fieldName: string;
}

export interface RelationPlan {
  /** The two Airtable field ids (sorted) joined with `+`: the same on every run, so a re-run finds the relation it made. */
  key: string;
  /** Side A: the "many" side of a one-to-many; for a many-to-many, the first field in the schema. Its Airtable field is the one whose values are read. */
  a: RelationSide;
  b: RelationSide;
  cardinality: 'one_to_many' | 'many_to_many';
  /** The Airtable field on side B did not exist (a link made without a reverse field): StoryOS makes the reverse field and names it. */
  reverseCreated: boolean;
  note?: string;
}

export interface DroppedField {
  table: string;
  field: string;
  type: string;
  why: string;
}

export interface BasePlan {
  base: AtBase;
  tables: TablePlan[];
  relations: RelationPlan[];
  dropped: DroppedField[];
  /** Fields copied once as plain data (computed in Airtable). */
  staticCopies: Array<{ table: string; field: string; type: string }>;
  /** Anything else the person is told that is not a dropped field: a link pair that is single on both sides, a field renamed to avoid a clash. */
  notes: string[];
}

const single = (f: AtField | undefined): boolean => f?.options?.['prefersSingleRecordLink'] === true;
const linked = (f: AtField): string | null => (typeof f.options?.['linkedTableId'] === 'string' ? (f.options['linkedTableId'] as string) : null);
const inverseOf = (f: AtField): string | null => (typeof f.options?.['inverseLinkFieldId'] === 'string' ? (f.options['inverseLinkFieldId'] as string) : null);

export function planBase(base: AtBase, tables: AtTable[]): BasePlan {
  const tableIds = new Set(tables.map((t) => t.id));
  const byField = new Map<string, { table: AtTable; field: AtField }>();
  for (const t of tables) for (const f of t.fields) byField.set(f.id, { table: t, field: f });

  const tablePlans: TablePlan[] = tables.map((table) => {
    const primary = table.fields.find((f) => f.id === table.primaryFieldId) ?? table.fields[0]!;
    return { table, primary, fields: table.fields.filter((f) => f.id !== primary.id).map((f) => planField(f, tableIds)) };
  });

  const dropped: DroppedField[] = [];
  const staticCopies: BasePlan['staticCopies'] = [];
  const notes: string[] = [];
  for (const tp of tablePlans) {
    for (const fp of tp.fields) {
      if (fp.how === 'dropped') dropped.push({ table: tp.table.name, field: fp.airtable.name, type: fp.airtable.type, why: fp.lost ?? 'not supported' });
      if (fp.how === 'static_copy') staticCopies.push({ table: tp.table.name, field: fp.airtable.name, type: fp.airtable.type });
    }
  }

  // Collapse link pairs. A field is a link field here only if the table plan kept it (a link to another base was dropped above).
  const kept = new Set(tablePlans.flatMap((tp) => tp.fields.filter((f) => f.how === 'relation').map((f) => f.airtable.id)));
  const consumed = new Set<string>();
  const relations: RelationPlan[] = [];
  for (const tp of tablePlans) {
    for (const fp of tp.fields) {
      const f = fp.airtable;
      if (fp.how !== 'relation' || consumed.has(f.id)) continue;
      const targetTableId = linked(f)!;
      const inv = inverseOf(f);
      const other = inv && kept.has(inv) ? byField.get(inv) : undefined;
      // The reverse must really be the other side of THIS link: it sits on the linked table and links back to this table.
      const paired = other && other.table.id === targetTableId && linked(other.field) === tp.table.id ? other : undefined;
      consumed.add(f.id);
      if (paired) consumed.add(paired.field.id);

      const mine: RelationSide = { tableId: tp.table.id, fieldId: f.id, fieldName: f.name };
      const theirs: RelationSide = paired
        ? { tableId: paired.table.id, fieldId: paired.field.id, fieldName: paired.field.name }
        : { tableId: targetTableId, fieldId: `${f.id}~reverse`, fieldName: `${f.name} (reverse)` };

      let a = mine;
      let b = theirs;
      let cardinality: RelationPlan['cardinality'] = 'many_to_many';
      let note: string | undefined;
      const mineSingle = single(f);
      const theirsSingle = paired ? single(paired.field) : false;
      if (mineSingle && !theirsSingle) {
        cardinality = 'one_to_many';
      } else if (!mineSingle && theirsSingle) {
        cardinality = 'one_to_many';
        a = theirs;
        b = mine;
      } else if (mineSingle && theirsSingle) {
        note = `"${tp.table.name}.${f.name}" and its reverse field each take one record in Airtable. StoryOS has no one-to-one relation, so they are imported as many-to-many.`;
      }
      const key = [f.id, paired ? paired.field.id : `${f.id}~reverse`].sort().join('+');
      // The values are read from the Airtable field that really exists on side A; when A is the made-up reverse side, read B's real field instead.
      relations.push({ key, a, b, cardinality, reverseCreated: !paired, ...(note ? { note } : {}) });
      if (note) notes.push(note);
    }
  }
  return { base, tables: tablePlans, relations, dropped, staticCopies, notes };
}

/** The Airtable field whose values carry the links of a relation (the real one: a made-up reverse field holds no data). */
export function sourceSide(r: RelationPlan): { side: 'a' | 'b'; tableId: string; fieldId: string } {
  const a = r.a;
  if (!a.fieldId.endsWith('~reverse')) return { side: 'a', tableId: a.tableId, fieldId: a.fieldId };
  return { side: 'b', tableId: r.b.tableId, fieldId: r.b.fieldId };
}
