"""A small builder for Excalidraw scenes.

Text is placed freely rather than bound to shapes, and arrows are unbound, so a
scene stays valid however its shapes are moved in Excalidraw. Text uses Virgil
(fontFamily 1), the font render.mjs embeds, so the editable file and the
rendered image match.
"""
import json
import pathlib
import random

INK = "#1e1e1e"
QUIET = "#495057"
BLUE = "#a5d8ff"
GREEN = "#b2f2bb"
YELLOW = "#ffec99"
VIOLET = "#d0bfff"
GREY = "#e9ecef"
RED = "#ffc9c9"
ORANGE = "#ffd8a8"
WHITE = "#ffffff"
GREEN_INK = "#2f9e44"
ORANGE_INK = "#e8590c"
RED_INK = "#e03131"
BLUE_INK = "#1971c2"

CHAR = 0.6  # Virgil's average advance, as a share of the font size


def text_width(s, size):
    return max(len(line) for line in s.split("\n")) * size * CHAR


class Scene:
    def __init__(self, seed):
        self.rng = random.Random(seed)
        self.elements = []

    def _add(self, kind, x, y, w, h, **extra):
        el = {
            "id": f"{kind}-{len(self.elements)}",
            "type": kind,
            "x": x, "y": y, "width": w, "height": h, "angle": 0,
            "strokeColor": INK, "backgroundColor": "transparent",
            "fillStyle": "solid", "strokeWidth": 2, "strokeStyle": "solid",
            "roughness": 1, "opacity": 100, "groupIds": [], "frameId": None,
            "roundness": None, "seed": self.rng.randrange(1, 2**31), "version": 1,
            "versionNonce": self.rng.randrange(1, 2**31), "isDeleted": False,
            "boundElements": None, "updated": 1796025600000, "link": None, "locked": False,
        }
        el.update(extra)
        self.elements.append(el)
        return el

    def box(self, x, y, w, h, fill="transparent", dashed=False, width=2, color=INK):
        return self._add("rectangle", x, y, w, h, backgroundColor=fill, roundness={"type": 3},
                         strokeStyle="dashed" if dashed else "solid", strokeWidth=width, strokeColor=color)

    def ellipse(self, x, y, w, h, fill="transparent", dashed=False, width=2, color=INK):
        return self._add("ellipse", x, y, w, h, backgroundColor=fill,
                         strokeStyle="dashed" if dashed else "solid", strokeWidth=width, strokeColor=color)

    def text(self, x, y, s, size=20, color=INK, align="left", w=None):
        """Top-left at (x, y); with align="center", x is the centre."""
        width = w if w is not None else text_width(s, size)
        height = len(s.split("\n")) * size * 1.25
        if align == "center":
            x -= width / 2
        return self._add("text", x, y, width, height, strokeColor=color, text=s, originalText=s,
                         fontSize=size, fontFamily=1, textAlign=align, verticalAlign="top",
                         containerId=None, autoResize=True, lineHeight=1.25)

    def node(self, x, y, w, h, title, sub=None, fill="transparent", dashed=False, size=20, sub_size=15):
        """A box with a title and an optional second line, centred."""
        self.box(x, y, w, h, fill, dashed)
        if sub is None:
            lines = len(title.split("\n"))
            self.text(x + w / 2, y + (h - lines * size * 1.25) / 2, title, size, align="center", w=w - 16)
        else:
            lines = len(sub.split("\n"))
            top = y + (h - size * 1.25 - lines * sub_size * 1.25 - 4) / 2
            self.text(x + w / 2, top, title, size, align="center", w=w - 16)
            self.text(x + w / 2, top + size * 1.25 + 4, sub, sub_size, QUIET, align="center", w=w - 16)

    def arrow(self, points, dashed=False, color=INK, both=False, head=True, width=2):
        x0, y0 = points[0]
        rel = [[px - x0, py - y0] for px, py in points]
        xs = [p[0] for p in rel]
        ys = [p[1] for p in rel]
        return self._add("arrow", x0, y0, max(xs) - min(xs), max(ys) - min(ys), points=rel,
                         strokeColor=color, strokeStyle="dashed" if dashed else "solid", strokeWidth=width,
                         roundness={"type": 2}, startBinding=None, endBinding=None,
                         startArrowhead="arrow" if both else None, endArrowhead="arrow" if head else None,
                         lastCommittedPoint=None, elbowed=False)

    def label(self, x, y, s, size=15, color=QUIET, align="left"):
        """A short edge label: no box, quiet ink."""
        return self.text(x, y, s, size, color, align)

    def save(self, path):
        doc = {
            "type": "excalidraw",
            "version": 2,
            "source": "https://excalidraw.com",
            "elements": self.elements,
            "appState": {"viewBackgroundColor": "#ffffff", "gridSize": None},
            "files": {},
        }
        pathlib.Path(path).write_text(json.dumps(doc, indent=1))
        return path
