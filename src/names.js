// Names shown to customers on Discord. Staff pages and documents keep the full GW names.

const PAINT_PREFIX = /^(?:Base|Layer|Shade|Contrast|Dry|Technical|Air|Pro Tone|Spray|Texture)\s*:\s*/i;

/**
 * Paints are sold to the store as 6-packs ("Base: Khorne Red 12ml x6"), but a customer is buying one bottle,
 * so show "Khorne Red (Base)". Everything else is returned unchanged.
 */
export function customerName(name, category) {
  if (!name) return name;
  const m = /^WH (?:Colour|Pro) - (.+)$/i.exec(category || '');
  const isPaint = !!m || PAINT_PREFIX.test(name);
  if (!isPaint) return name;
  const type = m ? (m[1].trim().toLowerCase() === 'tone' ? 'Pro Tone' : m[1].trim()) : name.match(PAINT_PREFIX)[0].replace(/\s*:\s*$/, '');
  const bottle = name
    .replace(PAINT_PREFIX, '')
    .replace(/\(\s*\d+\s*ml\s*\)|\b\d+\s*ml\b/gi, '')              // (24ml) / 12ml
    .replace(/\(\s*\d+\s*-?\s*(?:pack|pk)\s*\)|\b\d+\s*-?\s*(?:pack|pk)\b/gi, '') // (6-Pack) / 6 Pack / (6pk)
    .replace(/\bx\s?\d+\b/gi, '')                                   // x6
    .replace(/\bjuc\b/gi, '')
    .replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').trim();
  return bottle ? `${bottle} (${type})` : name;
}

/**
 * Make text a customer typed safe to show in a Discord message: no markdown tricks such as
 * [masked links](…), headings or mentions — it just appears as the plain words they typed.
 */
export const mdSafe = text => String(text ?? '').replace(/([\\*_~`|>\[\]()#<@:-])/g, '\\$1').replace(/\s+/g, ' ').slice(0, 200);
