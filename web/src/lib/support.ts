export const supportMessageLimit = 3000;
export const supportEmailLimit = 254;
export const supportRequestIdPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';

export function supportRequestId(value: string | null): string {
  return value && new RegExp('^' + supportRequestIdPattern + '$').test(value) ? value : '';
}

export function reportProblemHref(requestId?: string): string {
  return requestId ? '/support/report?requestId=' + encodeURIComponent(requestId) : '/support/report';
}
