/**
 * What an upload form may carry besides its file (audit F-009).
 *
 * Only the file had a size limit. busboy's own defaults take any number of text fields of 1 MB
 * each, held in memory before a handler (or an ownership check) runs: 40 of them kept 38 MB for one
 * request, in a container with 512 MB, from any customer account. Every upload route spreads this
 * and adds its own `fileSize`; `upload-limits.spec.ts` fails for a route that does not.
 */
export const UPLOAD_LIMITS = {
  files: 1,
  fields: 10,
  fieldNameSize: 100,
  fieldSize: 10 * 1024,
  parts: 12,
} as const;
