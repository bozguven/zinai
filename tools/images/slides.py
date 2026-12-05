#!/usr/bin/env python3
"""Render Instagram picture posts (1080x1350) from a JSON spec: photo slides (stills from the night,
4:5 crop around a centre point) and text slides, in the Bosphore sur Seine house style.
  python3 tools/images/slides.py spec.json   ->  out/bosphore-sur-seine/img/<id>-<n>.jpg
Spec: {"id": "ph1", "slides": [{"photo": "/abs/still.jpg", "cx": 0.6, "kicker": "...", "title": "...", "body": "..."}, ...]}
"""
import json, os, sys, base64, html
from PIL import Image, ImageEnhance
from playwright.sync_api import sync_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
FONTS = os.path.join(ROOT, 'videos/e10/assets/fonts')
OUT = os.path.join(ROOT, 'out/bosphore-sur-seine/img'); os.makedirs(OUT, exist_ok=True)
W, H = 1080, 1350

def crop45(path, cx, cy=0.5, grade=True):
    im = Image.open(path).convert('RGB'); w, h = im.size
    cw, ch = (int(h * 4 / 5), h) if w / h > 0.8 else (w, int(w * 5 / 4))
    x = int(min(max(w * cx - cw / 2, 0), w - cw)); y = int(min(max(h * cy - ch / 2, 0), h - ch))
    im = im.crop((x, y, x + cw, y + ch)).resize((W, H), Image.LANCZOS)
    if grade:
        im = ImageEnhance.Color(im).enhance(0.86); im = ImageEnhance.Brightness(im).enhance(1.06); im = ImageEnhance.Contrast(im).enhance(1.04)
    tmp = '/tmp/' + os.path.basename(path) + f'.crop{cx}.jpg'; im.save(tmp, quality=92); return tmp

def b64(p, mime): return f'data:{mime};base64,' + base64.b64encode(open(p, 'rb').read()).decode()

def page(sl):
    E = lambda s: html.escape(s or '').replace('\n', '<br>')
    font = lambda f: b64(os.path.join(FONTS, f), 'font/woff2')
    bg = f"background-image:url('{b64(crop45(sl['photo'], sl.get('cx', .5), sl.get('cy', .5)), 'image/jpeg')}');" if sl.get('photo') else ''
    shade = sl.get('shade', 'low' if sl.get('photo') else 'none')
    return f'''<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{{font-family:U;font-weight:900;src:url({font("unbounded-latin-900-normal.woff2")})}}
@font-face{{font-family:U;font-weight:900;src:url({font("unbounded-latin-ext-900-normal.woff2")});unicode-range:U+0100-024F}}
@font-face{{font-family:F;font-weight:500;src:url({font("fira-sans-condensed-latin-500-normal.woff2")})}}
@font-face{{font-family:F;font-weight:700;src:url({font("fira-sans-condensed-latin-700-normal.woff2")})}}
@font-face{{font-family:F;font-weight:700;src:url({font("fira-sans-condensed-latin-ext-700-normal.woff2")});unicode-range:U+0100-024F}}
@font-face{{font-family:F;font-weight:500;src:url({font("fira-sans-condensed-latin-ext-500-normal.woff2")});unicode-range:U+0100-024F}}
html,body{{margin:0}} .s{{position:relative;width:{W}px;height:{H}px;overflow:hidden;background:#0d1330 center/cover no-repeat;{bg}color:#f6f2e6}}
.sh{{position:absolute;inset:0;background:{ {'low':'linear-gradient(180deg,#0d133088 0%,#0d133000 22%,#0d133000 55%,#0d1330dd 100%)','full':'linear-gradient(180deg,#0d1330cc,#0d1330b0 50%,#0d1330ee)','none':'none'}[shade] }}}
.brand{{position:absolute;top:58px;left:0;right:0;text-align:center;font:700 28px/1 F;letter-spacing:.32em;opacity:.9}}
.box{{position:absolute;left:80px;right:80px;bottom:{sl.get('bottom',110)}px;{'top:50%;bottom:auto;transform:translateY(-50%);' if sl.get('center') else ''}text-align:{sl.get('align','left')}}}
.k{{font:700 34px/1.2 F;letter-spacing:.18em;color:#decf58;text-transform:uppercase;margin-bottom:22px}}
.t{{font:900 {sl.get('size',96)}px/1.02 U;letter-spacing:-.03em;text-wrap:balance;text-shadow:0 4px 30px #0008}}
.b{{font:500 40px/1.35 F;margin-top:26px;opacity:.95;text-shadow:0 2px 16px #000a}}
.pill{{display:inline-block;margin-top:34px;padding:16px 36px;border-radius:999px;background:#decf58;color:#141a3a;font:700 40px/1 F}}
.cr{{position:absolute;bottom:34px;left:0;right:0;text-align:center;font:500 22px/1 F;opacity:.7}}
</style></head><body><div class="s"><div class="sh"></div><div class="brand">BOSPHORE SUR SEINE</div>
<div class="box">{f'<div class="k">{E(sl.get("kicker"))}</div>' if sl.get('kicker') else ''}{f'<div class="t">{E(sl.get("title"))}</div>' if sl.get('title') else ''}{f'<div class="b">{E(sl.get("body"))}</div>' if sl.get('body') else ''}{f'<div class="pill">{E(sl.get("pill"))}</div>' if sl.get('pill') else ''}</div>
{f'<div class="cr">{E(sl.get("credit"))}</div>' if sl.get('credit') else ''}</div></body></html>'''

def main(spec):
    sp = json.load(open(spec)); outs = []
    with sync_playwright() as p:
        b = p.chromium.launch(); pg = b.new_page(viewport={'width': W, 'height': H})
        for n, sl in enumerate(sp['slides'], 1):
            pg.set_content(page(sl)); pg.wait_for_timeout(250)
            f = os.path.join(OUT, f"{sp['id']}-{n}.png"); pg.screenshot(path=f)
            Image.open(f).convert('RGB').save(f[:-4] + '.jpg', quality=92); os.remove(f); outs.append(f[:-4] + '.jpg')
        b.close()
    print('\n'.join(outs))

if __name__ == '__main__': main(sys.argv[1])
