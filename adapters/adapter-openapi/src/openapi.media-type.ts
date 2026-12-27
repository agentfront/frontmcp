/** How a value is written in a media type. */
export type MediaTypeKind = 'json' | 'form' | 'multipart' | 'other';

/** The media type each kind but `other` is written in. */
export const MEDIA_TYPE_OF_KIND = {
  json: 'application/json',
  form: 'application/x-www-form-urlencoded',
  multipart: 'multipart/form-data',
};

/** How a value is written in the media type, which can have parameters: `application/json; charset=utf-8`. */
export function mediaTypeKindOf(mediaType: string): MediaTypeKind {
  const essence = essenceOf(mediaType);
  if (essence === MEDIA_TYPE_OF_KIND.json || essence.endsWith('+json')) return 'json';
  if (essence === MEDIA_TYPE_OF_KIND.form) return 'form';
  return essence === MEDIA_TYPE_OF_KIND.multipart ? 'multipart' : 'other';
}

/** Whether it names a range, such as `*\/*` or `application/*+json`, rather than the one type a `content-type` names. */
export function isMediaRange(mediaType: string): boolean {
  return !/^[^/*]+\/[^/*]+$/.test(essenceOf(mediaType));
}

/** Whether a range of media types has `text/plain` in it. */
export function takesPlainText(mediaRange: string): boolean {
  return /^(?:\*|text)\/\*$/.test(essenceOf(mediaRange));
}

/** Whether a range of media types has `application/json` or a type like it in it, rather than files, as `image/*` has. */
export function takesJson(mediaRange: string): boolean {
  return /^(?:\*|text|application)\//.test(essenceOf(mediaRange));
}

function essenceOf(mediaType: string): string {
  return mediaType.split(';', 1)[0].trim().toLowerCase();
}
