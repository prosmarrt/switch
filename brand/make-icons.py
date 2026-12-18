"""Regenerate the app icons from brand/prosmart-mark.jpg.

The source is the brand mark on a flat dark-teal square (RGB 13,56,90), so it
needs no rim clean-up: pad it to square, upscale once to a 1024 master, and
render every size from that master. Run from the repo root:

    python3 brand/make-icons.py
"""
from PIL import Image, ImageFilter

SRC = "brand/prosmart-mark.jpg"
OUT = "public/icons"
BG = (13, 56, 90)          # the source's own background, used for every canvas
MASTER = 1024

src = Image.open(SRC).convert("RGB")
side = max(src.size)
sq = Image.new("RGB", (side, side), BG)
sq.paste(src, ((side - src.width) // 2, (side - src.height) // 2))
master = sq.resize((MASTER, MASTER), Image.LANCZOS).filter(
    ImageFilter.UnsharpMask(radius=1.4, percent=55, threshold=2)
)

# Where the mark sits on the master: the house runs y70-751, the wordmark
# block y807-946, x122-859. The crop keeps the house and the circuit, and
# leaves the wordmark out.
ART = (100, 20, 880, 800)   # 780x780 square around the house
FULL = (100, 40, 900, 990)  # 800x950: the whole lock-up with a little air


def fit(im, box, canvas=512):
    """Scale im to fit inside a `box` square and centre it on a canvas."""
    w, h = im.size
    s = box / max(w, h)
    im2 = im.resize((max(1, round(w * s)), max(1, round(h * s))), Image.LANCZOS)
    out = Image.new("RGB", (canvas, canvas), BG)
    out.paste(im2, ((canvas - im2.width) // 2, (canvas - im2.height) // 2))
    return out


full = master.crop(FULL)
art = master.crop(ART)

# 512 "any": the whole lock-up. Big surfaces (install dialog, store) show it
# large enough for the wordmark and the tagline to read. Fitted, not stretched:
# the lock-up is taller than it is wide, and the canvas is its own background.
fit(full, 512).save(f"{OUT}/icon-512.png")

# maskable: the mark alone, held inside the 80% safe circle so no launcher
# shape clips it. Android draws the maskable at 48dp, where the wordmark is a
# smudge, so it carries the same crop as the 192.
fit(art, 410).save(f"{OUT}/icon-maskable-512.png")

# 192 and the iOS 180 are launcher sizes (iOS shows the 180 at 60pt): the
# wordmark and the tagline do not survive there, so both carry the mark alone.
art.resize((192, 192), Image.LANCZOS).save(f"{OUT}/icon-192.png")
art.resize((180, 180), Image.LANCZOS).save(f"{OUT}/apple-touch-icon-180.png")
print("wrote", OUT)
