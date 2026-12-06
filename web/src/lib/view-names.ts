// The file list only needs to know whether a name has a viewable extension, so it
// ships this short pattern instead of the type table in view.ts. A unit test keeps
// the two lists identical.
const extensions = /^.+\.(?:png|jpe?g|gif|webp|avif|pdf|txt|text|md|markdown|log|csv|tsv|json|ya?ml|mp3|m4a|aac|wav|ogg|oga|opus|flac|weba|mp4|m4v|webm|ogv|mov)$/i;

export function canView(name: string) {
  return extensions.test(name);
}

export function viewPath(id: string) {
  return `/view/${id}`;
}
