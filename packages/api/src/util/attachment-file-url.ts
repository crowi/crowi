/** The URL the attachment stream route serves; also what gets written into page bodies. */
export function attachmentFileUrl(id: string): string {
  return `/api/attachments/${id}`;
}
