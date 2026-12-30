import { decodeAttributeValue, isScriptUrl, RAW_TEXT_END, URL_ATTRIBUTES } from './sanitize-html';

/** What the markup written so far ends in; `skipped` is a comment or the content of a raw-text element. */
type Place = 'text' | 'tag' | 'beforeValue' | 'value' | 'skipped';

interface OpenValue {
  isUrl: boolean;
  /** The quote that ends it; whitespace or `>` ends one without. */
  quote: string | undefined;
  markup: string;
  /** What the author wrote or trusted before the first other value. */
  authored: string | undefined;
}

const WHITESPACE = /[\t\n\f\r ]/;
const UNQUOTED_VALUE_END = /[\t\n\f\r >]/g;
const COMMENT_END = /--!?>/g;
const DECLARATION_END = />/g;

/**
 * The markup of a template, read as an HTML parser reads it while it is written, so that the value of a URL attribute
 * is checked as a whole.
 */
export class TemplateMarkup {
  private output = '';
  // A template can be the attributes of a tag that another one writes, so it begins as if inside a tag
  private place: Place = 'tag';
  private isTagAssumed = true;
  /** `undefined` while the name of the tag is being read. */
  private tagName: string | undefined = '';
  private isSelfClosing = false;
  /** Within `<svg>` or `<math>` a parser reads no element's content as raw text. */
  private isForeign = false;
  private name = '';
  private hasNameEnded = false;
  private value: OpenValue | undefined;
  private skippedEnd = COMMENT_END;

  /** Adds `piece`; `isAuthored` when the author of the template wrote or trusted it. */
  write(piece: string, isAuthored: boolean): void {
    let index = 0;
    while (index < piece.length) {
      if (this.place === 'text') index = this.readText(piece, index);
      else if (this.place === 'skipped') index = this.readSkipped(piece, index);
      else if (this.place === 'value') index = this.readValue(piece, index, isAuthored);
      else index = this.readTag(piece, index);
    }
  }

  /** The whole markup, once everything is written. */
  finish(): string {
    this.closeValue();
    return this.output;
  }

  private readText(piece: string, start: number): number {
    const open = piece.indexOf('<', start);
    if (open === -1) return this.copy(piece, start, piece.length);
    if (piece[open + 1] === '!' || piece[open + 1] === '?') {
      this.place = 'skipped';
      this.skippedEnd = piece.startsWith('<!--', open) ? COMMENT_END : DECLARATION_END;
      return this.copy(piece, start, open + 2);
    }
    this.place = 'tag';
    this.isTagAssumed = false;
    this.tagName = undefined;
    this.name = '';
    this.hasNameEnded = false;
    return this.copy(piece, start, open + 1);
  }

  private readSkipped(piece: string, start: number): number {
    this.skippedEnd.lastIndex = start;
    const end = this.skippedEnd.exec(piece);
    if (!end) return this.copy(piece, start, piece.length);
    this.place = 'text';
    return this.copy(piece, start, end[0].endsWith('>') ? end.index + end[0].length : end.index);
  }

  private readTag(piece: string, index: number): number {
    const character = piece[index];
    if (this.isTagAssumed && character === '<' && (beginsTag(piece, index) || piece.startsWith('<!--', index))) {
      this.place = 'text';
      return index;
    }
    if (this.tagName === undefined && !/^\/?(?:[A-Za-z]|$)/.test(this.name + character)) {
      this.place = this.name === '' ? 'text' : 'skipped';
      this.skippedEnd = DECLARATION_END;
      return index;
    }
    if (this.place === 'beforeValue' && character !== '>') {
      if (WHITESPACE.test(character)) return this.copy(piece, index, index + 1);
      const quote = character === '"' || character === "'" ? character : undefined;
      this.place = 'value';
      this.value = {
        isUrl: URL_ATTRIBUTES.has(this.name.toLowerCase()),
        quote,
        markup: '',
        authored: undefined,
      };
      return quote ? this.copy(piece, index, index + 1) : index;
    }
    this.readTagCharacter(character);
    return this.copy(piece, index, index + 1);
  }

  private readTagCharacter(character: string): void {
    if (character === '>') {
      const tagName = (this.tagName ?? this.name).toLowerCase();
      if (/^\/?(svg|math)$/.test(tagName)) this.isForeign = tagName[0] !== '/' && !this.isSelfClosing;
      const hasRawText = !this.isForeign && !this.isSelfClosing && Object.hasOwn(RAW_TEXT_END, tagName);
      this.place = hasRawText ? 'skipped' : 'text';
      if (hasRawText) this.skippedEnd = RAW_TEXT_END[tagName];
      this.isTagAssumed = false;
    } else if (this.tagName === undefined && (WHITESPACE.test(character) || (character === '/' && this.name !== ''))) {
      this.tagName = this.name;
      this.name = '';
    } else if (character === '=' && this.tagName !== undefined && this.name !== '') {
      this.place = 'beforeValue';
    } else if (character === '/' && this.tagName !== undefined) {
      this.name = '';
    } else if (WHITESPACE.test(character)) {
      this.hasNameEnded = true;
    } else {
      this.name = this.hasNameEnded ? character : this.name + character;
      this.hasNameEnded = false;
    }
    this.isSelfClosing = character === '/';
  }

  private readValue(piece: string, start: number, isAuthored: boolean): number {
    const value = this.value as OpenValue;
    let end = value.quote ? piece.indexOf(value.quote, start) : endOfUnquotedValue(piece, start);
    if (end === -1) end = piece.length;
    const tag = this.isTagAssumed ? tagWithin(piece, start, end) : -1;
    const isCutShort = tag !== -1;
    if (isCutShort) end = tag;
    if (!isAuthored) value.authored ??= value.markup;
    value.markup += piece.slice(start, end);
    if (end === piece.length) return end;
    this.closeValue();
    if (isCutShort) this.place = 'text';
    return value.quote && !isCutShort ? this.copy(piece, end, end + 1) : end;
  }

  private closeValue(): void {
    if (this.value) this.output += checkedValue(this.value);
    this.value = undefined;
    this.place = 'tag';
    this.name = '';
    this.hasNameEnded = false;
  }

  private copy(piece: string, start: number, end: number): number {
    this.output += piece.slice(start, end);
    return end;
  }
}

/** Whether the `<` at `open` begins a tag. One that ends the piece does: the name of its tag comes next. */
function beginsTag(piece: string, open: number): boolean {
  const next = piece[open + 1];
  return next === undefined || /[A-Za-z/]/.test(next);
}

function tagWithin(piece: string, start: number, end: number): number {
  for (let index = start; index < end; index++) {
    if (piece[index] === '<' && beginsTag(piece, index)) return index;
  }
  return -1;
}

function endOfUnquotedValue(piece: string, start: number): number {
  UNQUOTED_VALUE_END.lastIndex = start;
  return UNQUOTED_VALUE_END.exec(piece)?.index ?? -1;
}

/** The value as it is, or `#` for a script URL that the author did not write or trust as one. */
function checkedValue({ isUrl, markup, authored }: OpenValue): string {
  if (!isUrl || authored === undefined || isScriptUrl(decodeAttributeValue(authored))) return markup;
  return isScriptUrl(decodeAttributeValue(markup)) ? '#' : markup;
}
