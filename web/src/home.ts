/** Where this page comes from. helpers/portal.c serves a signed copy of the site on the console itself. */

const PORTAL = "https://portal.mart.fyi";
export const HELPER_ORIGIN = "http://127.0.0.1:9040";

export const servedByHelper = () => globalThis.location?.origin === HELPER_ORIGIN;

/** Votes and counts live on the website, whichever copy of the page is open. */
export const apiUrl = (path: string) => (servedByHelper() ? `${PORTAL}${path}` : path);
