// Branded HTML copy of an email, built from the plain text the PM sees and edits.
// Everything typed is escaped; the only links are the ones this module is handed.
// Used by both the sub profile/document links and the request-for-proposal emails, so subs see one look everywhere.
const baseUrl = () => process.env.APP_URL || 'https://go.lucasindustrial.us';
const escH = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const URL_ONLY = /^https?:\/\/[^\s<>"]+$/;
const DETAIL_LINE = /^(PROJECT|LOCATION|DATES|PHASES|SKILLS NEEDED|CREW NEEDED|SCOPE):/;
const NOTE_AFTER_LINK = /^(the link works|keep this email)/i;

function detailsBox(block){
  const lines = block.split('\n'); let rows = '';
  for(const ln of lines){
    const m = DETAIL_LINE.exec(ln);
    if(m){ const v = ln.slice(m[0].length).trim(); rows += '<tr><td style="padding:3px 12px 3px 0;vertical-align:top;font-size:11px;letter-spacing:.04em;color:#6b7780;white-space:nowrap">' + escH(m[1]) + '</td><td style="padding:3px 0;font-size:13.5px;line-height:1.5;color:#1f2a33">' + escH(v) + '</td></tr>'; }
    else if(/^as always,/i.test(ln.trim())) rows += '<tr><td></td><td style="padding:0 0 4px;font-size:12px;font-style:italic;color:#6b7780">' + escH(ln.trim()) + '</td></tr>';
    else if(ln.trim()) rows += '<tr><td></td><td style="padding:2px 0;font-size:13.5px;line-height:1.5;color:#1f2a33;white-space:pre-wrap">' + escH(ln.replace(/^\s+/, '  ').trimEnd()) + '</td></tr>';
  }
  return '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#f6f8fa;border-radius:8px;margin:0 0 16px"><tr><td style="padding:12px 14px"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%">' + rows + '</table></td></tr></table>';
}

// opts: { button: 'label', secondary: { label, url } (optional second, quieter button) }
function render(text, opts){
  opts = opts || {};
  const blocks = String(text || '').replace(/\r/g, '').trim().split(/\n{2,}/).map(b => b.trim()).filter(Boolean);
  const P = 'margin:0 0 14px;font-size:15px;line-height:1.6;color:#1f2a33';
  let out = '', sig = null;
  const last = blocks.length - 1;
  if(blocks.length > 3 && !URL_ONLY.test(blocks[last]) && !DETAIL_LINE.test(blocks[last]) && blocks[last].split('\n').length >= 2 && !/:$/.test(blocks[last].split('\n')[0])) sig = blocks.pop();
  for(let i = 0; i < blocks.length; i++){
    const b = blocks[i];
    if(URL_ONLY.test(b)){
      const note = blocks[i + 1] && NOTE_AFTER_LINK.test(blocks[i + 1]) ? blocks[++i] : '';
      out += '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 16px"><tr><td><a href="' + escH(b) + '" style="display:inline-block;background:#0a3fb0;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;border-radius:8px;padding:12px 22px">' + escH(opts.button || 'Open') + '</a></td>'
        + (opts.secondary && URL_ONLY.test(opts.secondary.url || '') ? '<td style="padding-left:10px"><a href="' + escH(opts.secondary.url) + '" style="display:inline-block;background:#ffffff;color:#4b5863;text-decoration:none;font-weight:700;font-size:15px;border-radius:8px;padding:10.5px 20px;border:1.5px solid #b8c1c8">' + escH(opts.secondary.label) + '</a></td>' : '')
        + '</tr></table>'
        + (opts.finePrint ? '<p style="margin:-6px 0 12px;font-size:12.5px;line-height:1.5;color:#6b7780">' + escH(opts.finePrint) + '</p>' : '')
        + '<p style="margin:0 0 16px;font-size:12.5px;line-height:1.6;color:#6b7780">Or copy this link into your browser:<br><a href="' + escH(b) + '" style="color:#6b7780">' + escH(b) + '</a>' + (note ? '<br>' + escH(note) : '') + '</p>';
    }else if(DETAIL_LINE.test(b)){
      // a details block can run on over blank lines (a scope note): take everything up to the link or the closing line
      let blk = b; while(blocks[i + 1] && !URL_ONLY.test(blocks[i + 1]) && !/^reach out/i.test(blocks[i + 1])) blk += '\n' + blocks[++i];
      out += detailsBox(blk);
    }else out += '<p style="' + P + '">' + escH(b).replace(/\n/g, '<br>') + '</p>';
  }
  if(sig){ const L = sig.split('\n'); out += '<div style="border-top:1px solid #e6e9ec;margin-top:6px;padding-top:12px;font-size:13px;line-height:1.55;color:#1f2a33"><b>' + escH(L[0]) + '</b>' + (L.length > 1 ? '<br><span style="color:#6b7780">' + L.slice(1).map(escH).join('<br>') + '</span>' : '') + '</div>'; }
  const logo = baseUrl() + '/logo-full.png';
  return '<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f3f5f7">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f7"><tr><td align="center" style="padding:20px 12px">'
    + '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="width:100%;max-width:520px;background:#ffffff;border:1px solid #e1e6ea;border-radius:10px;font-family:Arial,Helvetica,sans-serif">'
    + '<tr><td style="padding:16px 22px;border-bottom:4px solid #ffdc4b"><img src="' + escH(logo) + '" alt="Lucas Industrial" height="40" style="display:block;height:40px;width:auto;border:0"></td></tr>'
    + '<tr><td style="padding:22px">' + out + '</td></tr></table></td></tr></table></body></html>';
}
module.exports = { render, escH, URL_ONLY };
