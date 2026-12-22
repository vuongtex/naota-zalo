const ENTITY = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text from outside (an OAuth redirect, an API error) made safe to place in an HTML page. */
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => ENTITY[ch]);
