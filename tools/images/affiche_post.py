"""Picture post 1080x1350 in the style of the edition II poster (paper, poster blue, Jost caps, date box, the blue hand).
usage: python3 affiche_post.py photo.jpg out.jpg NAME [--poster poster.jpg] [--focus 0.5,0.4]"""
import sys, argparse, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter
ROOT = __file__.rsplit('/tools/', 1)[0]
BLUE, RED, PAPER = (39, 65, 142), (206, 52, 54), (245, 245, 242)
W, H = 1080, 1350
def font(size, wght):
    f = ImageFont.truetype(f'{ROOT}/assets/fonts/Jost-VF.ttf', size)
    f.set_variation_by_axes([wght]); return f
def paper():
    im = Image.new('RGB', (W, H), PAPER); d = ImageDraw.Draw(im); rnd = random.Random(7)
    for y in range(0, H, 6):  # the poster's fine dot weave
        for x in range((y // 6 % 2) * 3, W, 6):
            g = 226 + rnd.randint(0, 12); d.point((x, y), (g, g, g - 2))
    return im
def hand(poster):
    p = Image.open(poster).convert('RGB').resize((1080, 1350)).crop((860, 565, 1080, 1000))
    a = p.convert('L').point(lambda v: 0 if v > 215 else (255 if v < 175 else int((215 - v) * 6.3)))
    p.putalpha(a.filter(ImageFilter.GaussianBlur(0.6))); return p
def spaced(d, xy, text, f, fill, track):
    x, y = xy
    for ch in text:
        d.text((x, y), ch, font=f, fill=fill); x += d.textlength(ch, font=f) + track
    return x
def width(d, text, f, track): return sum(d.textlength(c, font=f) for c in text) + track * (len(text) - 1)
ap = argparse.ArgumentParser(); ap.add_argument('photo'); ap.add_argument('out'); ap.add_argument('name')
ap.add_argument('--poster', default=f'{ROOT}/assets/affiche-edition-2.jpg'); ap.add_argument('--focus', default='0.5,0.4')
a = ap.parse_args()
im = paper(); d = ImageDraw.Draw(im)
M = 72
# header: the wordmark as on the poster
spaced(d, (M, 54), 'BOSPHORE SUR SEINE', font(46, 500), BLUE, 6)
# photo window (4:5-ish), thin blue frame
px, py, pw, ph = M, 132, W - 2 * M, 820
ph_ = Image.open(a.photo).convert('RGB'); fx, fy = map(float, a.focus.split(','))
s = max(pw / ph_.width, ph / ph_.height); r = ph_.resize((round(ph_.width * s), round(ph_.height * s)), Image.LANCZOS)
cx = min(max(int(r.width * fx - pw / 2), 0), r.width - pw); cy = min(max(int(r.height * fy - ph / 2), 0), r.height - ph)
im.paste(r.crop((cx, cy, cx + pw, cy + ph)), (px, py))
d.rectangle((px - 1, py - 1, px + pw, py + ph), outline=BLUE, width=3)
# artist name, big, poster line-up lettering
size = 128
while size > 60 and width(d, a.name.upper(), font(size, 600), 6) > W - 2 * M: size -= 4
nf = font(size, 600); y = py + ph + 30 + (128 - size) * 0.7
spaced(d, (M - 4, y), a.name.upper(), nf, BLUE, 6); y = py + ph + 30
# date box, as on the poster
y2 = y + 168; bf = font(36, 500); cells = ['19.12.2026', 'SAMEDI', '19H — 02H']; cw = (W - 2 * M) / 3
d.rectangle((M, y2, W - M, y2 + 58), outline=BLUE, width=3)
for i, t in enumerate(cells):
    if i: d.line((M + cw * i, y2, M + cw * i, y2 + 58), fill=BLUE, width=3)
    tw = width(d, t, bf, 1); spaced(d, (M + cw * i + (cw - tw) / 2, y2 + 8), t, bf, BLUE, 1)
d.text((M, y2 + 84), 'NANNA · PORT DE MONTEBELLO · 75005 PARIS', font=font(30, 500), fill=BLUE)
# the poster's blue hand, holding the frame's corner
try:
    h = hand(a.poster); h = h.resize((int(h.width * 0.62), int(h.height * 0.62)), Image.LANCZOS)
    im.paste(h, (W - h.width + 4, 18), h)
except Exception as e: print('hand skipped:', e, file=sys.stderr)
im.save(a.out, quality=94); print(a.out)
