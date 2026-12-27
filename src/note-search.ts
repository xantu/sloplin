type SearchField = 'title' | 'body' | 'all' | 'tag' | 'notebook' | 'is' | 'created' | 'updated';
type SearchTerm = { field: SearchField; value: string; exclude: boolean };
export type SearchQuery = { terms: SearchTerm[]; error: string | null };
export type SearchNote = {
  title: string;
  body: string;
  notebook?: string;
  tags?: readonly string[];
  todo?: boolean;
  completed?: number;
  created?: number;
  updated?: number;
};

function dateTerm(value: string): { start: number; end: number; operator: string } | null {
  const match = /^(>=|<=|>|<)?(\d{4}-\d{2}-\d{2})$/.exec(value);
  if (!match) return null;
  const start = Date.parse(`${match[2]}T00:00:00.000Z`);
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== match[2]) return null;
  return { start, end: start + 86400000, operator: match[1] ?? '=' };
}

export function parseSearch(input: string): SearchQuery {
  const terms: SearchTerm[] = [];
  let index = 0;
  while (index < input.length) {
    while (/\s/.test(input[index] ?? '') && index < input.length) index++;
    if (index >= input.length) break;
    const exclude = input[index] === '-';
    if (exclude) index++;
    const fieldMatch = /^(title|body|tag|notebook|is|created|updated):/i.exec(input.slice(index));
    const field = fieldMatch ? fieldMatch[1].toLowerCase() as SearchField : 'all';
    if (fieldMatch) index += fieldMatch[0].length;
    let value = '';
    if (input[index] === '"') {
      const end = input.indexOf('"', index + 1);
      if (end < 0) return { terms: [], error: 'Close the quoted search phrase.' };
      value = input.slice(index + 1, end);
      index = end + 1;
      if (index < input.length && !/\s/.test(input[index])) {
        return { terms: [], error: 'Separate search terms with spaces.' };
      }
    } else {
      const start = index;
      while (index < input.length && !/\s/.test(input[index])) index++;
      value = input.slice(start, index);
    }
    if (!value) return { terms: [], error: 'Enter a value for each search term.' };
    value = value.toLocaleLowerCase();
    if (field === 'is' && !['note', 'todo', 'completed', 'uncompleted'].includes(value)) {
      return { terms: [], error: 'Use is:note, is:todo, is:completed, or is:uncompleted.' };
    }
    if ((field === 'created' || field === 'updated') && !dateTerm(value)) {
      return { terms: [], error: 'Use dates like created:2025-01-31 or updated:>=2025-01-31.' };
    }
    terms.push({ field, value, exclude });
  }
  return { terms, error: null };
}

export function matchesSearch(query: SearchQuery, note: SearchNote): boolean {
  if (query.error) return false;
  const title = note.title.toLocaleLowerCase();
  const body = note.body.toLocaleLowerCase();
  return query.terms.every(term => {
    let found: boolean;
    if (term.field === 'title') found = title.includes(term.value);
    else if (term.field === 'body') found = body.includes(term.value);
    else if (term.field === 'notebook') found = (note.notebook ?? '').toLocaleLowerCase().includes(term.value);
    else if (term.field === 'tag') found = (note.tags ?? []).some(tag => tag.toLocaleLowerCase().includes(term.value));
    else if (term.field === 'is') {
      found = term.value === 'note' ? !note.todo : term.value === 'todo' ? Boolean(note.todo)
        : Boolean(note.todo) && (term.value === 'completed' ? (note.completed ?? 0) > 0 : !(note.completed ?? 0));
    } else if (term.field === 'created' || term.field === 'updated') {
      const date = dateTerm(term.value);
      const time = note[term.field] ?? 0;
      found = Boolean(date && time && (date.operator === '>=' ? time >= date.start
        : date.operator === '>' ? time >= date.end : date.operator === '<=' ? time < date.end
        : date.operator === '<' ? time < date.start : time >= date.start && time < date.end));
    } else found = title.includes(term.value) || body.includes(term.value);
    return term.exclude ? !found : found;
  });
}
