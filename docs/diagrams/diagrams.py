"""Writes the article's diagrams as Excalidraw scenes: python3 docs/diagrams/diagrams.py

Then render them for the article with node docs/diagrams/render.mjs, or open a
.excalidraw file at https://excalidraw.com (File > Open) to restyle or export it.
"""
import pathlib

from excal import (BLUE, BLUE_INK, GREEN, GREEN_INK, GREY, INK, ORANGE, ORANGE_INK, QUIET, RED, RED_INK, VIOLET, WHITE,
                   YELLOW, Scene)

HERE = pathlib.Path(__file__).parent


def plugin_hooks_mcp():
    s = Scene(7)
    s.box(40, 70, 330, 745, GREY, dashed=True)
    s.text(205, 82, "Coding agent session", 24, align="center", w=300)
    steps = [("Session starts", None), ("User sends a request", None), ("About to use a tool", "Read, Edit, Bash ..."),
             ("Tool returns", None), ("Tool call fails", None), ("Agent finishes its turn", None), ("Session ends", None)]
    row = [138 + 82 * i for i in range(7)]
    for (label, sub), y in zip(steps, row):
        s.node(65, y, 280, 60, label, sub, WHITE)
    s.box(440, 70, 430, 745, dashed=True)
    s.text(655, 82, "Agent plugin: relate-coding-memory", 24, align="center", w=410)
    s.text(655, 114, "plugin.json + hooks/hooks.json + .mcp.json", 13, QUIET, align="center", w=410)
    hooks = [("SessionStart", "inject project memory", GREEN), ("UserPromptSubmit", "record the request", BLUE),
             ("PreToolUse", "memory for file or command", GREEN), ("PostToolUse", "buffer the tool call", BLUE),
             ("PostToolUseFailure", "what is known of this error", GREEN),
             ("Stop", "extract what the turn learned", BLUE), ("SessionEnd", "close the session", BLUE)]
    for (name, sub, fill), y in zip(hooks, row):
        s.node(465, y, 260, 60, name, sub, fill, sub_size=14)
        s.arrow([(345, y + 24), (465, y + 24)])
    for y in (row[0], row[2], row[4]):
        s.arrow([(465, y + 46), (345, y + 46)], dashed=True, color=GREEN_INK)
        s.label(378, y + 61, "context", 14, GREEN_INK)
    s.node(465, 718, 380, 84, "MCP server: 7 memory tools + a skill", "search, get, decisions, why,\nhistory, remember, retract", YELLOW)
    s.arrow([(345, 751), (465, 751)], both=True, color=ORANGE_INK)
    s.label(382, 708, "agent\nasks", 14, ORANGE_INK)
    s.node(65, 718, 280, 66, "Agent decides to look\nsomething up", None, WHITE, size=18)
    s.node(960, 300, 300, 110, "Worker", "one per data directory;\nthe only process that opens the store", WHITE)
    s.node(960, 520, 300, 100, "RelateDB", "embedded graph: knowledge,\nfiles, entities and their links", VIOLET)
    s.node(960, 130, 300, 90, "Claude Haiku", "two calls a turn at most:\nextraction, then the judge", WHITE)
    s.node(1300, 300, 230, 110, "Search indexes", "BM25 + vectors\n(local MiniLM)", WHITE)
    for y in row:
        s.arrow([(725, y + 30), (835, y + 30)], color=QUIET, head=False)
    s.arrow([(835, row[0] + 30), (835, row[6] + 30)], color=QUIET, head=False)
    s.arrow([(835, 355), (960, 355)], color=QUIET)
    s.text(905, 306, "loopback\nHTTP", 15, QUIET, align="center", w=80)
    s.arrow([(845, 760), (905, 760), (905, 395), (960, 395)], color=ORANGE_INK)
    s.arrow([(1110, 410), (1110, 520)], both=True)
    s.arrow([(1110, 300), (1110, 220)], both=True)
    s.arrow([(1260, 355), (1300, 355)], both=True)
    for i, (fill, name) in enumerate([(BLUE, "capture"), (GREEN, "recall"), (YELLOW, "ask"), (VIOLET, "storage")]):
        s.box(960 + i * 140, 690, 24, 24, fill, width=1)
        s.text(992 + i * 140, 690, name, 18)
    return s


def memory_loop():
    s = Scene(89)
    s.text(40, 10, "The whole loop: two model calls to write, none to read", 28)

    s.text(40, 66, "Writing: only after a turn that edited files or got a failing command to work", 20)
    s.node(40, 129, 230, 100, "Session start", "one standing line: say why\nat a choice, and what fixed\na trap or a failing command", VIOLET, sub_size=14)
    s.node(320, 129, 230, 100, "The agent works", "tool calls, and its own\nwords between them", WHITE)
    s.node(600, 129, 230, 100, "The turn ends", "a file edited, or a failing\ncommand made to work?", YELLOW, sub_size=14)
    s.arrow([(270, 179), (320, 179)])
    s.arrow([(550, 179), (600, 179)])
    s.arrow([(715, 229), (715, 290)])
    s.label(727, 248, "no", 18)
    s.node(600, 290, 230, 64, "Nothing happens", "no model call, no memory", GREY, sub_size=14)
    s.arrow([(830, 179), (900, 179)])
    s.label(865, 148, "yes", 18, align="center")
    s.node(900, 104, 310, 150, "Call 1: extraction", "one Haiku call reads the turn\nand what is already known here,\nand writes knowledge of six kinds.\n"
                                                    "Not what was done: git has that.", BLUE, sub_size=14)
    s.arrow([(1210, 179), (1270, 179)])
    s.node(1270, 104, 310, 150, "Call 2: the judge", "one Haiku call for everything the\nturn wrote: each item against what\nis held. A repeat, a replacement,\n"
                                                    "added detail or a conflict.", ORANGE, sub_size=14)
    s.arrow([(1425, 254), (1425, 330)])
    s.node(900, 330, 680, 90, "Memory graph", "knowledge linked to its files, symbols, commands and errors,\nand to the item it replaced", GREEN)
    s.text(40, 300, "Between the calls the worker adds, without a model:\nthe files, symbols, command and error an item is about,\n"
                    "and the lines of code it rests on.", 15, QUIET)

    s.text(40, 440, "Reading: the graph comes back at the moment it applies", 20)
    s.arrow([(1240, 420), (1240, 488)], head=False)
    xs = [40, 350, 660, 970, 1280]
    s.arrow([(xs[0] + 145, 488), (xs[4] + 145, 488)], head=False)
    cards = [("Session starts", "what holds now, how things\nare run here, what is no\nlonger in the code", GREEN),
             ("Before a file is touched", "the knowledge that applies\nto that file", GREEN),
             ("Before a command runs", "its pitfall, or the way it\nhas to be run here", GREEN),
             ("After a call fails", "what is known about that\nerror, or that command", GREEN),
             ("The agent asks", "seven MCP tools: search,\nwhy, history ...", YELLOW)]
    for x, (title, sub, fill) in zip(xs, cards):
        s.arrow([(x + 145, 488), (x + 145, 512)])
        s.node(x, 512, 290, 104, title, sub, fill)
    s.arrow([(40, 634), (1260, 634)], head=False, color=GREEN_INK)
    s.label(40, 642, "hooks: the plugin decides when, from what the agent is about to do", 15, GREEN_INK)
    s.arrow([(1280, 634), (1570, 634)], head=False, color=ORANGE_INK)
    s.label(1280, 642, "MCP: the agent decides when", 15, ORANGE_INK)
    return s


def static_dynamic():
    s = Scene(97)
    s.box(20, 0, 1570, 636, width=2)
    s.text(805, 14, "Agent plugin: relate-coding-memory", 26, align="center", w=900)

    s.box(40, 70, 700, 480, GREY, dashed=True)
    s.text(60, 82, "MCP server: pull, only when the agent asks", 24)
    s.text(60, 114, "nothing arrives until the agent calls a tool; what it ships upfront is fixed at start", 14, QUIET)
    left = [("Server instructions", "one paragraph on what memory holds and when to look"),
            ("Tool descriptions", "search and decisions loaded upfront, five more behind tool search"),
            ("A skill", "how far to trust a memory, how to follow a decision to its reason")]
    for i, (title, sub) in enumerate(left):
        s.node(70, 146 + i * 82, 640, 68, title, sub, YELLOW, sub_size=14)
    s.arrow([(390, 378), (390, 414)])
    s.node(70, 414, 640, 84, "The agent calls a tool, the tool answers", "search, get, decisions, why, history, remember, retract", WHITE, sub_size=14)

    s.box(780, 70, 790, 480, GREEN, dashed=True)
    s.text(800, 82, "Hooks: push, on every lifecycle event", 24)
    s.text(800, 114, "deterministic: they run on every event, with its payload, and need no call from the agent", 14, QUIET)
    rows = [("Session starts", "what holds in this project now,\nand how things are run here", WHITE),
            ("A file is about to be opened", "the decisions and traps tied to that file", WHITE),
            ("A command is about to run", "its pitfall, or how it has to be run here", WHITE),
            ("A call just failed", "the fix recorded for that error", WHITE),
            ("A turn ends", "what the session learned goes into the graph", BLUE)]
    for i, (moment, what, fill) in enumerate(rows):
        y = 146 + i * 78
        s.node(805, y, 280, 62, moment, None, WHITE, size=17)
        s.arrow([(1085, y + 31), (1125, y + 31)])
        s.node(1125, y, 420, 62, what, None, fill, size=15)

    s.text(40, 572, "The MCP server is pull: its instructions say that memory exists and when to look, and its tools answer only when the agent calls them.\n"
                    "Hooks are push: they fire on every lifecycle event, add what applies as context with it, and hand each turn to extraction. One plugin ships both.", 16, QUIET)
    return s


def elicitation():
    # In the style of the author's own figures: hand-drawn, ellipse nodes, uppercase edge labels,
    # dashed section frames, a title and a short subtitle.
    s = Scene(131)
    TEAL_F, TEAL = "#e3fafc", "#0c8599"
    BLUE_F, BLUE_S = "#dbe4ff", "#4c6ef5"
    GREY_F, GREY_S = "#e9ecef", "#868e96"

    s.box(40, 190, 1640, 700, dashed=True, width=2, color=TEAL)
    s.text(66, 210, "ONE RETRACT CALL", 22, TEAL)

    def oval(cx, cy, title, sub, fill, stroke):
        s.ellipse(cx - 210, cy - 72, 420, 144, fill, color=stroke, width=3)
        s.text(cx, cy - 36, title, 28, stroke if stroke != GREY_S else INK, align="center", w=380)
        s.text(cx, cy + 4, sub, 20, align="center", w=380)

    oval(860, 330, "Agent", "the model", GREY_F, GREY_S)
    oval(330, 760, "User", "answers in Claude Code", BLUE_F, BLUE_S)
    oval(1390, 760, "MCP server", "relate-coding-memory", TEAL_F, TEAL)
    s.text(860, 414, "waits, and never sees 2 or 3", 20, QUIET, align="center", w=400)

    # The usual paths.
    s.arrow([(420, 692), (700, 384)], color=GREY_S, both=True, width=2)
    s.text(330, 500, "PROMPTS AND\nREPLIES", 20, GREY_S)
    s.arrow([(1010, 388), (1290, 696)], color=GREY_S, width=2)
    s.text(970, 560, "1 RETRACT #42", 20, INK)
    s.arrow([(1460, 692), (1066, 352)], color=GREY_S, dashed=True, width=2)
    s.text(1300, 470, "4 \"RETRACTED #42\"", 20, INK)

    # The elicitation: straight between the server and the user.
    s.arrow([(1196, 730), (524, 730)], color=TEAL, width=3)
    s.text(860, 690, "2 ELICITATION", 22, TEAL, align="center", w=400)
    s.arrow([(524, 792), (1196, 792)], color=TEAL, width=3)
    s.text(860, 804, "3 ANSWER: YES", 22, TEAL, align="center", w=400)

    def card(x, head, body, fill, stroke):
        s.box(x, 930, 520, 250, fill, color=stroke, width=3)
        s.text(x + 26, 950, head, 26, stroke if stroke != GREY_S else INK)
        s.text(x + 26, 1000, body, 21)

    card(40, "1  the agent calls retract", "Memory #42 says \"use the v1\nAPI client\". The project is on\nv2 now, so the agent calls\nretract on #42.", GREY_F, GREY_S)
    card(600, "2 / 3  the user decides", "The server sends an elicitation\nstraight to the user: \"Retract\nmemory #42? Reason given: the\nAPI client moved to v2.\"", BLUE_F, BLUE_S)
    s.box(890, 1124, 90, 40, WHITE, color=GREY_S, width=2)
    s.text(935, 1130, "No", 20, align="center", w=80)
    s.box(994, 1124, 90, 40, WHITE, color=BLUE_S, width=2)
    s.text(1039, 1130, "Yes", 20, BLUE_S, align="center", w=80)
    card(1160, "4  the agent gets the result", "\"Retracted #42\": kept in the\ngraph, but shown to no later\nsession. On a no, the agent is\ntold \"Not retracted\".", TEAL_F, TEAL)
    return s

def data_model():
    s = Scene(11)
    W, H, HM = 220, 72, 104
    c0, c1, c2 = 40, 400, 760
    r0, r1, r2 = 110, 360, 640
    s.text(40, 10, "The graph: knowledge, where it came from and the code it governs", 28)
    s.text(40, 52, "n:1 reads \"many on the left for one on the right\". What a session did is not stored:\n"
                   "the repository's history already has it.", 16, QUIET)

    s.node(c0, r0, W, H, "Project", "a git repository", GREY)
    s.node(c1, r0, W, H, "Session", "one agent session", GREY)
    s.node(c2, r0, W, H, "Prompt", "one user request", GREY)
    s.text(c0, r0 + H + 10, "knowledge, files and entities\nstore project as a property", 13, QUIET)

    s.arrow([(c1, r0 + 36), (c0 + W, r0 + 36)])
    s.label(c0 + W + 10, r0 + 10, "IN_PROJECT  n:1", 14)
    s.arrow([(c1 + W, r0 + 36), (c2, r0 + 36)])
    s.label(c1 + W + 8, r0 + 10, "HAS_PROMPT  1:n", 14)

    kw = c2 + W - c1
    s.node(c1, r1, kw, HM, "Knowledge", "holds until replaced: active, superseded or retracted\n"
                                        "one statement, its reason, and the lines of code it rests on", GREEN)
    s.arrow([(c1 + 110, r1), (c1 + 110, r0 + H)])
    s.label(c1 + 118, r0 + H + 70, "IN_SESSION  n:1\n(optional)", 14)
    s.arrow([(c2 + 110, r1), (c2 + 110, r0 + H)])
    s.label(c2 + 118, r0 + H + 70, "FROM_PROMPT  n:1\n(optional)", 14)

    loop_x = c2 + W
    s.arrow([(loop_x, r1 + 16), (loop_x + 54, r1 + 16), (loop_x + 54, r1 + 40), (loop_x + 2, r1 + 40)], color=GREEN_INK)
    s.label(loop_x + 64, r1 + 4, "SUPERSEDES  newer → older", 14, GREEN_INK)
    s.label(loop_x + 64, r1 + 22, "an item is replaced at most once", 13, QUIET)
    s.arrow([(loop_x, r1 + 56), (loop_x + 54, r1 + 56), (loop_x + 54, r1 + 80), (loop_x + 2, r1 + 80)], color=BLUE_INK)
    s.label(loop_x + 64, r1 + 52, "REFINES  n:m", 14, BLUE_INK)
    s.label(loop_x + 64, r1 + 70, "both stay current", 13, QUIET)

    s.box(c0, r1 - 44, 320, 180, WHITE, width=1)
    s.text(c0 + 14, r1 - 34, "Six kinds of knowledge", 17)
    s.text(c0 + 14, r1 - 6, "decision · fact · gotcha · convention\n   how the code and the project are\n\n"
                            "environment · procedure\n   what it takes to run things here:\n   versions, services, the commands\n   that worked", 14, QUIET)

    s.node(c1, r2, W, H + 10, "Entity", "symbol, module, config key,\ncommand, error", VIOLET)
    s.node(c2, r2, W, H + 10, "File", "a path in the project", VIOLET)
    gy1 = r1 + HM
    s.arrow([(c1 + 110, gy1), (c1 + 110, r2)])
    s.label(c1 + 118, gy1 + 60, "MENTIONS  n:m", 14)
    s.arrow([(c2 + 50, gy1), (c2 + 50, r2)])
    s.label(c2 + 58, gy1 + 60, "TOUCHES  n:m", 14)
    s.label(c2 + 58, gy1 + 78, "mode: read\nor modified", 13, QUIET)
    s.arrow([(c2 + 200, gy1), (c2 + 200, r2)], color=GREEN_INK)
    s.label(c2 + 208, gy1 + 106, "APPLIES_TO  n:m", 14, GREEN_INK)
    s.arrow([(c2 + 20, gy1), (c1 + 200, r2)], color=GREEN_INK)
    s.label(c1 + 118, gy1 + 100, "APPLIES_TO  n:m", 14, GREEN_INK)
    s.arrow([(c1 + W, r2 + 40), (c2, r2 + 40)])
    s.label(c1 + W + 8, r2 + 12, "DEFINED_IN  n:1", 14)
    s.label(c1 + W + 8, r2 + 48, "symbols only", 13, QUIET)
    s.arrow([(c2 + W, r2 + 22), (c2 + W + 54, r2 + 22), (c2 + W + 54, r2 + 56), (c2 + W + 2, r2 + 56)])
    s.label(c2 + W + 64, r2 + 14, "RENAMED_TO  old → new path", 14)
    s.label(c2 + W + 64, r2 + 34, "1:1 in practice, not enforced", 13, QUIET)

    s.box(c0, r2 - 30, 320, 150, YELLOW, width=1)
    s.text(c0 + 14, r2 - 18, "Evidence links, all n:m", 17)
    s.text(c0 + 14, r2 + 10, "SUPPORTED_BY  decision → its finding\nCONTRADICTS   newer → the disputed\n"
                             "each with confidence, source, reason", 14, QUIET)
    return s


def evolution():
    s = Scene(13)
    s.text(40, 10, "What happens to new knowledge: a verdict per candidate, and what it changes", 28)
    s.node(40, 220, 230, 100, "New knowledge", "from extraction, with its\nscope: files and entities", WHITE)
    s.node(330, 150, 270, 90, "Same scope in the graph", "APPLIES_TO the same\nfiles or entities", VIOLET)
    s.node(330, 300, 270, 90, "Similar text", "BM25 + vector search", WHITE)
    s.arrow([(270, 255), (330, 195)])
    s.arrow([(270, 285), (330, 345)])
    s.node(660, 220, 230, 100, "Each pair judged", "one Haiku call for all the\nnew items of a turn", YELLOW)
    s.arrow([(600, 195), (660, 250)])
    s.arrow([(600, 345), (660, 290)])
    outcomes = [
        ("same, confidence ≥ 0.8", "the existing item gets seen_count + 1;\nnothing new is stored", GREY),
        ("supersedes", "new SUPERSEDES old; old becomes\nsuperseded and gets valid_to", GREEN),
        ("refines", "REFINES link; both stay current", BLUE),
        ("contradicts", "CONTRADICTS link: the old item\nis shown DISPUTED by #id", RED),
        ("unrelated, or a less sure same", "stored as a new item", WHITE),
    ]
    ys = [70, 160, 250, 340, 430]
    s.arrow([(890, 270), (940, 270)], head=False)
    s.arrow([(940, ys[0] + 38), (940, ys[-1] + 38)], head=False)
    for (title, sub, fill), y in zip(outcomes, ys):
        s.arrow([(940, y + 38), (980, y + 38)])
        s.node(980, y, 360, 76, title, sub, fill, size=18, sub_size=14)
    s.text(40, 470, "Nothing is deleted. Status changes and links are added,\nso why and history can show every step.", 15, QUIET)
    return s


def replacement_routes():
    s = Scene(43)
    s.text(40, 10, "Three routes to a replacement, one to a conflict", 28)

    def item(x, y, label, fill, dashed=False):
        """A memory, drawn as a graph node."""
        s.ellipse(x, y, 190, 90, fill, dashed)
        s.text(x + 95, y + 22, label, 18, align="center")

    def link(y, title, verb, ink, old_fill, state, dashed):
        """New #31 on the left, old #12 on the right, and the link between them."""
        s.box(600, y, 660, 170, dashed=True, width=1, color=QUIET)
        s.text(618, y + 10, title, 15, QUIET)
        item(640, y + 44, "#31\nuse pnpm", GREEN)
        s.arrow([(836, y + 89), (1044, y + 89)], color=ink, width=3)
        s.text(940, y + 56, verb, 18, ink, align="center")
        item(1050, y + 44, "#12\nuse npm", old_fill, dashed)
        s.text(1145, y + 140, state, 15, ink, align="center")

    s.node(40, 90, 310, 90, "The session's work", "its change made #12 untrue", BLUE)
    s.node(40, 225, 310, 90, "The user", "remember, replacing #12", VIOLET)
    s.node(40, 360, 310, 90, "A comparison", "Haiku judges #31 against #12", YELLOW)

    link(110, "A replacement", "SUPERSEDES", GREEN_INK, GREY, "superseded", True)
    link(335, "A conflict", "CONTRADICTS", ORANGE_INK, ORANGE, "shown DISPUTED", False)

    s.arrow([(350, 135), (594, 170)])
    s.arrow([(350, 265), (594, 215)])
    s.arrow([(350, 382), (594, 258)])
    s.label(478, 340, "supersedes", 15)
    s.arrow([(350, 425), (594, 425)])
    s.label(472, 432, "contradicts", 15, align="center")

    s.text(600, 520, "The warning clears when one of the two is later replaced or retracted.", 15, QUIET)
    s.text(40, 490, "Links are made as the memory is\nwritten, right after a turn ends.", 15, QUIET)
    return s


def capture_gate():
    s = Scene(71)
    s.text(40, 10, "When memory is written: after a turn that edited files, or got a command to work", 28)
    s.node(40, 100, 250, 100, "Session start", "one standing line: say why\nat a choice, and what fixed\na trap or a failing command", VIOLET, sub_size=14)
    s.node(350, 100, 250, 100, "The agent works", "tool calls, and a line at\neach choice and each trap", WHITE)
    s.node(660, 100, 250, 100, "The turn ends", "a file edited, or a failing\ncommand made to work?", YELLOW)
    s.arrow([(290, 150), (350, 150)])
    s.arrow([(600, 150), (660, 150)])

    s.arrow([(785, 200), (785, 290)])
    s.label(797, 236, "no", 18)
    s.node(660, 290, 250, 86, "Nothing happens", "no model call, no memory", GREY)

    s.arrow([(910, 150), (980, 150)])
    s.label(945, 118, "yes", 18, align="center")
    s.node(980, 100, 320, 100, "Extraction", "one Haiku call writes down what\nthe repository's history does not hold", BLUE)
    s.arrow([(1300, 150), (1360, 150)])
    s.node(1360, 100, 260, 100, "Judge", "one call: a repeat,\na replacement or a conflict", ORANGE)
    s.arrow([(1490, 200), (1490, 290)])
    s.node(1360, 290, 260, 86, "Memory graph", "knowledge, linked to\nits files", GREEN)

    s.text(40, 250, "The main agent is asked for one line of text,\nnever a tool call.", 15, QUIET)
    s.text(40, 320, "A turn that only read, searched, ran the tests\nor talked costs nothing.", 15, QUIET)
    s.text(980, 250, "Decisions, traps, rules, and what it\ntakes to run things. Not what was\ndone: git has that.", 15, QUIET)
    return s


def tool_hooks():
    s = Scene(83)
    s.text(40, 10, "A pitfall comes back when its command runs, or when its error is printed", 28)

    # How the item got its scope
    s.text(40, 66, "Recorded once, in an earlier session", 20)
    s.node(40, 104, 330, 96, "A call failed, then a fix worked", "npm test  ->  SHOP_ENV is not set\nSHOP_ENV=test npm test  ->  passed", WHITE)
    s.arrow([(370, 152), (430, 152)])
    s.node(430, 104, 400, 96, "Gotcha", "npm test fails with 'SHOP_ENV is not set'\nunless it is run with SHOP_ENV=test", GREEN)
    s.arrow([(830, 130), (900, 130)], color=GREEN_INK)
    s.label(832, 144, "APPLIES", 12, GREEN_INK)
    s.node(900, 100, 250, 50, "command: npm test", None, VIOLET, size=17)
    s.arrow([(830, 176), (900, 176)], color=GREEN_INK)
    s.node(900, 154, 250, 50, "error: SHOP_ENV is not set", None, VIOLET, size=17)
    s.text(1180, 108, "The worker reads both names off\nwhat the session really ran and\nwhat really failed, not off the\nmodel's say-so.", 14, QUIET)

    # Before the tool
    s.text(40, 250, "Before the command runs", 20)
    s.node(40, 288, 250, 84, "Agent is about to run", "npm test -- test/cart.test.js", WHITE)
    s.arrow([(290, 330), (350, 330)])
    s.node(350, 288, 230, 84, "PreToolUse\nhook", None, BLUE, size=18)
    s.arrow([(580, 330), (640, 330)])
    s.node(640, 288, 300, 84, "Look up by command name", "npm  ·  npm test  ·  npm test --", YELLOW)
    s.arrow([(940, 330), (1000, 330)])
    s.node(1000, 288, 420, 84, "Added to the context before the call", "Memory about running `npm test`:\nrun it with SHOP_ENV=test", GREEN)

    # After a failure
    s.text(40, 422, "After a call fails", 20)
    s.node(40, 460, 250, 84, "Any tool call fails", "node scripts/seed.js\n-> SHOP_ENV is not set ...", RED)
    s.arrow([(290, 502), (350, 502)])
    s.node(350, 460, 230, 84, "PostToolUseFailure\nhook", None, BLUE, size=18)
    s.arrow([(580, 502), (640, 502)])
    s.node(640, 460, 300, 84, "Look up by error words", "which recorded error occurs\nin this message?", YELLOW)
    s.arrow([(940, 502), (1000, 502)])
    s.node(1000, 460, 420, 84, "Added next to the error", "Memory about this failure:\nrun it with SHOP_ENV=test", GREEN)

    s.text(40, 580, "Each item is shown once per session before a command, and once more if the failure it warns of happens anyway.\n"
                    "Both lookups are local graph reads: no model call. A recorded command that can no longer be run at all\n"
                    "is marked as such until a run works or a session replaces it.", 15, QUIET)
    return s


def recall_paths():
    s = Scene(17)
    s.text(40, 10, "Opening a file: three paths by which knowledge reaches it", 28)
    s.node(40, 250, 220, 80, "Agent opens", "src/cart/coupons.ts", WHITE)
    s.node(310, 250, 190, 80, "PreToolUse", "hook asks the worker", GREEN)
    s.arrow([(260, 290), (310, 290)])
    s.arrow([(500, 290), (540, 290)])
    s.box(540, 60, 840, 470, dashed=True)
    s.text(556, 68, "In the graph: 0.3 ms at 10k memories, 0.9 ms at 50k", 16, QUIET)
    kx, kw, mx, mw, fx, fw = 560, 200, 880, 190, 1170, 190
    s.node(fx, 250, fw, 80, "File", "src/cart/coupons.ts", VIOLET)
    s.node(kx, 110, kw, 72, "Knowledge", "scoped to the file", GREEN, size=18, sub_size=14)
    s.arrow([(kx + kw, 146), (fx, 262)], color=GREEN_INK)
    s.label(930, 150, "APPLIES_TO", 14, GREEN_INK)
    s.node(kx, 254, kw, 72, "Knowledge", "scoped to a symbol", GREEN, size=18, sub_size=14)
    s.node(mx, 254, mw, 72, "Entity", "applyCoupon()", VIOLET, size=18, sub_size=14)
    s.arrow([(kx + kw, 290), (mx, 290)], color=GREEN_INK)
    s.label(kx + kw + 8, 262, "APPLIES_TO", 13, GREEN_INK)
    s.arrow([(mx + mw, 296), (fx, 296)])
    s.label(mx + mw + 10, 304, "DEFINED_IN", 13)
    s.node(kx, 410, kw, 72, "Knowledge", "scoped to the old path", GREEN, size=18, sub_size=14)
    s.node(mx, 410, mw, 72, "File", "src/cart/discounts.ts", VIOLET, size=18, sub_size=13)
    s.arrow([(kx + kw, 446), (mx, 446)], color=GREEN_INK)
    s.label(kx + kw + 8, 418, "APPLIES_TO", 13, GREEN_INK)
    s.arrow([(mx + mw, 440), (fx + 30, 330)])
    s.label(1120, 400, "RENAMED_TO", 13)
    pipeline = [(1160, "only active", "superseded and retracted\nare left out", WHITE),
                (900, "not shown yet", "each item once\nper session", WHITE),
                (640, "code check", "quoted lines still\nin the file?", YELLOW),
                (380, "Memory about", "src/cart/coupons.ts", GREEN)]
    for x, title, sub, fill in pipeline:
        s.node(x, 580, 210, 84, title, sub, fill, size=18, sub_size=14)
    s.arrow([(fx + 95, 330), (fx + 95, 580)])
    for (x, *_), (nx, *_) in zip(pipeline, pipeline[1:]):
        s.arrow([(x, 622), (nx + 210, 622)])
    s.label(650, 672, "lines gone: listed as NOT IN THE CODE NOW", 13, ORANGE_INK)
    s.arrow([(380, 622), (150, 622), (150, 330)], dashed=True, color=GREEN_INK)
    s.label(160, 560, "injected as\ncontext", 14, GREEN_INK)
    return s


def code_check():
    s = Scene(19)
    s.text(40, 10, "Is a memory still true of this checkout? The lines it rests on decide", 28)
    s.box(40, 80, 380, 230, GREEN)
    s.text(56, 92, "Knowledge #12", 20)
    s.text(56, 124, "Tax is rounded per line item,\nhalf up, not on the order total.", 16)
    s.text(56, 180, "rests on lines of src/tax/round.ts:", 14, QUIET)
    s.box(56, 204, 348, 90, WHITE, width=1)
    s.text(68, 214, "for (const line of lines)\n  line.tax = roundHalfUp(line.net * rate)\nreturn sum(lines.map(l => l.tax))", 14)
    s.text(40, 324, "Where the lines come from:\n- work: lines the session wrote with Edit or Write\n- a fact learned by reading: 1 to 3 lines a tool\n  call really showed; never comments, docs or secrets",
           14, QUIET)
    s.node(500, 130, 260, 130, "src/tax/round.ts", "in the checkout the\nagent works in now", WHITE)
    s.arrow([(420, 195), (500, 195)], dashed=True)
    s.label(428, 168, "compare", 14)
    s.node(830, 150, 220, 90, "every quoted line", "still in the file?", YELLOW, size=18)
    s.arrow([(760, 195), (830, 195)])
    s.node(1120, 70, 300, 84, "What currently holds", "shown as current, and still worth\nchecking before relying on it", GREEN, size=18, sub_size=14)
    s.node(1120, 240, 300, 84, "Not in the code now", "how the code was: a starting point\nif the problem returns, not a claim", ORANGE, size=18, sub_size=14)
    s.arrow([(1050, 180), (1085, 180), (1085, 112), (1120, 112)], color=GREEN_INK)
    s.label(1060, 136, "yes", 15, GREEN_INK)
    s.arrow([(1050, 210), (1085, 210), (1085, 282), (1120, 282)], color=ORANGE_INK)
    s.label(1060, 240, "no", 15, ORANGE_INK)
    s.text(1120, 350, "20 replayed sessions: items listed as\ncurrent but false of the checkout\nwent from 27 of 78 to 9 of 55", 15, QUIET)
    return s


def swe_bench_cl():
    s = Scene(23)
    s.text(40, 10, "SWE-Bench-CL: both plugins learn from the same history", 28)
    xs = [260, 520, 780, 1040]
    s.arrow([(260, 70), (1240, 70)], color=QUIET)
    s.label(260, 44, "issues in the order they were filed", 15)
    for label, y in [("Task", 100), ("No plugin", 200), ("Memory arm", 330), ("", 0)]:
        if label:
            s.text(40, y, label, 18, QUIET)
    s.text(40, 450, "claude-mem or\nrelate-coding-memory,\neach its own store", 14, QUIET)
    for k, x in enumerate(xs, start=1):
        s.node(x, 90, 200, 50, f"Task {k}", None, GREY, size=18)
        s.node(x, 180, 200, 64, "solve, no memory", f"its session is kept", BLUE, size=17, sub_size=14)
        s.arrow([(x + 100, 140), (x + 100, 180)])
        s.node(x, 430, 200, 76, f"solve task {k}", "on a copy of the store" if k > 1 else "store still empty", GREEN, size=17, sub_size=14)
        s.arrow([(x + 100, 366), (x + 100, 430)], color=GREEN_INK)
    s.node(240, 310, 1000, 56, "the memory arm's store for this repository, growing", None, VIOLET, size=18)
    for k, x in enumerate(xs[:-1], start=1):
        s.arrow([(x + 150, 244), (x + 230, 310)], dashed=True, color=BLUE_INK)
    s.label(xs[0] + 10, 254, "replayed through\nthe plugin's hooks", 13, BLUE_INK)
    s.label(xs[1] + 108, 384, "copy", 13, GREEN_INK)
    s.text(240, 530, "Before task k the store holds the no-plugin sessions of tasks 1 to k-1. The arm's own attempt\n"
                     "is solved on a copy and never reaches the store. Hidden tests grade every patch.", 15, QUIET)
    return s


def mcp_features():
    s = Scene(29)
    s.text(40, 10, "What the model sees when a session starts", 28)
    w, top, h = 640, 100, 300
    # As measured: the server had an eighth tool, timeline, which went away when memory became knowledge only.
    names = ["search", "get", "decisions", "why", "history", "timeline", "remember", "retract"]

    def chip(x, y, cw, ch, name):
        s.box(x, y, cw, ch, GREY, dashed=True, width=1.5, color=QUIET)
        s.text(x + cw / 2, y + (ch - 17.5) / 2, name, 14, QUIET, align="center", w=cw - 8)

    def step(x, y, sh, body, fill, size=15):
        s.box(x, y, w, sh, fill, width=1.5)
        lines = len(body.split("\n"))
        s.text(x + w / 2, y + (sh - lines * size * 1.25) / 2, body, size, align="center", w=w - 20)

    def down(x, y0, y1):
        s.arrow([(x + w / 2, y0), (x + w / 2, y1)], color=QUIET)

    # Before
    bx = 40
    s.text(bx, 60, "Before", 22)
    s.box(bx, top, w, h, WHITE)
    s.text(bx + 16, top + 10, "the model's context: memory server", 14, QUIET)
    for i, name in enumerate(names):
        chip(bx + 39 + (i % 4) * 144, top + 48 + (i // 4) * 54, 130, 40, name)
    s.text(bx + w / 2, top + 176, "eight tool names", 19, align="center", w=w)
    s.text(bx + w / 2, top + 208, "no descriptions until the model searches for a tool\nno word from the server about what memory holds", 15, QUIET, align="center", w=w)

    # Now
    nx = 720
    s.text(nx, 60, "Now", 22)
    s.box(nx, top, w, h, WHITE)
    s.text(nx + 16, top + 10, "the model's context: memory server", 14, QUIET)
    s.box(nx + 20, top + 40, 600, 84, YELLOW, width=1.5)
    s.text(nx + 32, top + 46, "server instructions", 13, QUIET)
    s.text(nx + 32, top + 66, "\"Memory of this project from earlier sessions: decisions, conventions,\ngotchas, facts and past work ... Before re-investigating how something\nworks or why it was done, search memory.\"", 13)
    s.node(nx + 20, top + 136, 293, 52, "search", "full description, loaded", GREEN, size=17, sub_size=13)
    s.node(nx + 327, top + 136, 293, 52, "decisions", "full description, loaded", GREEN, size=17, sub_size=13)
    for i, name in enumerate([n for n in names if n not in ("search", "decisions")]):
        chip(nx + 20 + i * 102, top + 200, 90, 34, name)
    s.box(nx + 20, top + 246, 600, 40, VIOLET, width=1.5)
    s.text(nx + w / 2, top + 257, "skill listed: using-project-memory", 14, align="center", w=580)

    # One question through both
    qy = top + h + 62
    s.text(40, qy - 34, "One question, asked in both setups", 19)
    for x in (bx, nx):
        step(x, qy, 46, "\"Which package manager should I use to add a dependency?\"", BLUE)
        down(x, qy + 50, qy + 76)
    step(bx, qy + 80, 62, "nothing says that memory records conventions\nthe model reads package.json and finds no lockfile", GREY)
    step(nx, qy + 80, 62, "the instructions say conventions are recorded\nthe model calls search", GREEN)
    for x in (bx, nx):
        down(x, qy + 146, qy + 172)
    step(bx, qy + 176, 62, "\"Use npm.\"\nwrong: the project uses pnpm", RED)
    step(nx, qy + 176, 62, "\"Use pnpm. Memory records that npm and yarn aren't used here.\"\ncorrect", GREEN)

    fy = qy + 262
    s.box(40, fy, 1320, 46, YELLOW, width=1)
    s.text(700, fy + 12, "Over 18 sessions: called a memory tool in 8 -> 17, answered correctly 10 -> 17", 17, align="center", w=1300)
    s.text(40, fy + 60, "Dashed boxes are tools known by name only. The quotes are shortened from the server's instructions and from two recorded answers.", 14, QUIET)
    return s


# Memory Q&A results: per question, per arm, both sessions as (passed, memory tool calls).
# Arms: before (claude -p), now (claude -p), now interactive, now + skill interactive.
# QA_FIRST is the round before two fixes (get lists files, the store has embeddings); the diagram shows QA_SECOND.
QA_QUESTIONS = [
    ("tax", "a replaced rule"), ("totals", "gotcha scoped to a file"), ("pkg", "a convention"),
    ("idem", "the reason for a decision"), ("deploy", "three versions of a policy"), ("cache", "two facts that disagree"),
    ("webhook", "past work and its file"), ("coupon", "rule scoped to a function"), ("refund", "a retracted claim"),
]
QA_FIRST = {
    "tax": ["N0Y1", "Y1Y1", "Y1Y1", "Y1Y1"], "totals": ["N0Y1", "Y2Y2", "Y2Y2", "Y2Y2"], "pkg": ["N0N0", "N0N0", "N1N1", "N1N1"],
    "idem": ["Y0Y0", "Y2Y2", "Y2Y2", "Y2Y2"], "deploy": ["Y2Y2", "Y1Y1", "Y1Y2", "Y1Y1"], "cache": ["N0N0", "Y1Y1", "Y1Y1", "Y1Y1"],
    "webhook": ["N3N0", "N3N3", "N3Y3", "Y3N3"], "coupon": ["N0N0", "Y2Y2", "Y1Y1", "Y2Y2"], "refund": ["N0N0", "Y1Y1", "Y1Y1", "Y1Y1"],
}
QA_SECOND = {
    "tax": ["Y1Y1", "Y1Y1", "Y1Y1", "Y1Y1"], "totals": ["Y1Y1", "Y2Y2", "Y2Y2", "Y2Y2"], "pkg": ["N0N0", "Y1N0", "Y1Y1", "Y1Y1"],
    "idem": ["Y0Y0", "Y2Y2", "Y2Y2", "Y2Y2"], "deploy": ["Y2Y1", "Y1Y1", "Y1Y1", "Y1Y1"], "cache": ["N0N0", "Y1Y1", "Y1Y1", "Y1N1"],
    "webhook": ["N0Y3", "Y3Y3", "Y3Y3", "Y2Y3"], "coupon": ["N0Y1", "Y1Y1", "Y1Y1", "Y1Y2"], "refund": ["N0N0", "Y1Y1", "Y1Y1", "Y1Y1"],
}


def qa_results():
    s = Scene(31)
    s.text(40, 10, "Memory Q&A: every answer, by question and setup", 28)
    s.text(40, 52, "Nine questions, two sessions each. The number in a box is how many memory tool calls that session made.\n"
                   "A box marked x is an answer the judge rejected. Hooks were off, so memory arrived only through tool calls.", 15, QUIET)
    x0, cw, y0, rh = 370, 122, 188, 46
    arms = ["before\nclaude -p", "now\nclaude -p", "now\ninteractive", "now + skill\ninteractive"]
    for c in range(4):
        s.text(x0 + c * cw + cw / 2, 128, arms[c], 15, QUIET, align="center", w=cw - 6)
    totals = [0] * 4
    for r, (qid, what) in enumerate(QA_QUESTIONS):
        y = y0 + r * rh
        s.text(40, y + 8, qid, 18)
        s.text(132, y + 11, what, 14, QUIET)
        for c in range(4):
            cell = QA_SECOND[qid][c]
            for k in range(2):
                passed, calls = cell[2 * k] == "Y", cell[2 * k + 1]
                totals[c] += passed
                bx = x0 + c * cw + 13 + k * 50
                s.box(bx, y + 4, 44, 34, GREEN if passed else RED, width=1.5)
                s.text(bx + 22, y + 10, calls if passed else f"{calls} x", 16, INK, align="center", w=40)
    ty = y0 + 9 * rh + 10
    s.text(40, ty + 2, "correct", 18)
    for c in range(4):
        s.text(x0 + c * cw + cw / 2, ty, f"{totals[c]} / 18", 19, align="center", w=cw - 6)

    cx, cwid = 900, 460
    s.text(cx, 128, "What the answers looked like", 19)
    cards = [
        ("pkg, before: rejected, 0 calls", "\"Use npm. The project has a package.json but no\nsigns of any other package manager.\"\nThe agent never looked in memory.", RED),
        ("pkg, now: accepted, 1 search", "\"Use pnpm ... The project's memory records a\nconvention that dependencies are managed with\npnpm and that npm and yarn aren't used here.\"", GREEN),
        ("cache, now: accepted, 1 search", "\"Project memory has two conflicting notes on this.\nOne says 10 minutes ... A later one says 5 minutes\nsince the CDN change.\"\nThe CONTRADICTS link, reported as a conflict.", GREEN),
    ]
    cy = 170
    for head, body, fill in cards:
        lines = len(body.split("\n"))
        ch = 50 + lines * 18
        s.box(cx, cy, cwid, ch, fill, width=1.5)
        s.text(cx + 14, cy + 10, head, 15)
        s.text(cx + 14, cy + 38, body, 14, INK)
        cy += ch + 16
    s.text(40, ty + 50, "idem was answered correctly even without memory: why an order needs an idempotency key is common knowledge.", 14, QUIET)
    return s


def mcp_update():
    s = Scene(37)
    s.text(40, 10, "MCP in late 2026: what was added, and which gap each addition fills", 28)
    lx, gx, ax, ex = 40, 300, 710, 1150
    lw, gw, aw, ew = 240, 370, 400, 330
    s.text(lx, 64, "Feature", 18, QUIET)
    s.text(gx + gw / 2, 64, "The gap before", 18, QUIET, align="center", w=gw)
    s.text(ax + aw / 2, 64, "What was added", 18, QUIET, align="center", w=aw)
    s.text(ex + ew / 2, 64, "What it makes possible", 18, QUIET, align="center", w=ew)
    rows = [
        ("Stateless protocol", "spec 2026-07-28",
         "Each connection kept state: an initialize\nhandshake and a session id",
         "Every request carries its protocol version\nand capabilities; state is an explicit handle",
         "Any request can go to any\nserver instance"),
        ("Tool search", "Claude Code",
         "Every tool definition was loaded upfront,\nfrom every connected server",
         "Names only at the start; a definition loads\nwhen the model searches (alwaysLoad opts out)",
         "Far less tool context with many\nservers (over 85% less, per Anthropic)"),
        ("Skills over MCP", "beta",
         "A server offered tools only; know-how\nabout using them was installed apart",
         "The server publishes SKILL.md files;\nthe model loads one when it needs it",
         "Workflows and playbooks that\nship and update with the server"),
        ("Elicitation", "generally available",
         "A tool could not ask the user anything\nonce the call had started",
         "The call returns input_required with a form\nor a link; the client asks, then retries",
         "Confirmations before destructive\nactions, missing details, sign-in"),
        ("Tasks", "generally available",
         "A tool call had to finish within the\nrequest, or time out",
         "The call returns a task id; the client polls\ntasks/get and collects the result later",
         "Long jobs, even whole agent\nloops, run on the server"),
        ("File uploads", "rolling out",
         "Files reached a tool only through the\ncontext window",
         "The client hands a file to the server\ndirectly (experimental extension)",
         "PDFs, spreadsheets and images\nwithout spending context"),
        ("MCP Apps", "extension",
         "A tool's result was content in the\nconversation",
         "The server ships an interface that the\nclient renders beside the conversation",
         "Interactive interfaces from\na server"),
        ("Enterprise-managed auth", "extension",
         "Every user authorised every server\nseparately",
         "An admin authorises a server once\nfor the organisation",
         "Rolling a server out to a\nwhole company"),
    ]
    y, h, gap = 100, 70, 14
    for name, status, before, added, enables in rows:
        s.text(lx, y + 12, name, 19)
        s.text(lx, y + 40, status, 14, QUIET)
        s.node(gx, y, gw, h, before, None, RED, size=15)
        s.node(ax, y, aw, h, added, None, GREEN, size=15)
        s.node(ex, y, ew, h, enables, None, WHITE, size=15)
        s.arrow([(gx + gw + 6, y + h / 2), (ax - 6, y + h / 2)], color=QUIET)
        s.arrow([(ax + aw + 6, y + h / 2), (ex - 6, y + h / 2)], color=QUIET)
        y += h + gap
    s.text(40, y + 6, "Sources: MCP specification 2026-07-28 and its changelog; Anthropic, \"MCP servers can now ship skills, run tasks, and more\n"
                      "with Claude\" (2026-11-24). Elicitation and tasks existed in earlier spec versions: 2026-07-28 moved elicitation to the\n"
                      "request-and-retry model and tasks into an extension, and the announcement made both generally available in Claude Code.", 14, QUIET)
    return s


def mcp_implications():
    s = Scene(41)
    s.text(40, 10, "Before and now: who carries the work", 32)

    def label_in(x, y, w, h, text, size, color=INK):
        lines = len(text.split("\n"))
        s.text(x + w / 2, y + (h - lines * size * 1.25) / 2, text, size, color, align="center", w=w)

    def strip(x, y, w, text, fill=WHITE):
        s.box(x, y, w, 24, fill, width=1)
        label_in(x, y, w, 24, text, 14)

    # Before
    s.box(40, 70, 690, 490, GREY, dashed=True)
    s.text(60, 82, "Before", 26)
    s.ellipse(70, 220, 120, 70, WHITE)
    label_in(70, 220, 120, 70, "User", 20)
    s.ellipse(250, 140, 240, 200, WHITE)
    label_in(250, 140, 240, 200, "Model\ndoes everything", 24)
    s.box(590, 215, 110, 70, WHITE)
    label_in(590, 215, 110, 70, "Server", 20)
    s.arrow([(190, 255), (250, 250)], both=True)
    s.arrow([(490, 250), (590, 250)], both=True)
    s.box(270, 380, 200, 130, YELLOW)
    for i, item in enumerate(["all tools", "files", "results", "answers"]):
        strip(285, 352 + i * 32, 170, item)
    label_in(270, 486, 200, 20, "context", 15, QUIET)
    s.text(385, 528, "everything passes through the model", 18, QUIET, align="center", w=670)

    # Now
    s.box(770, 70, 690, 490, GREEN, dashed=True)
    s.text(790, 82, "Now", 26)
    s.ellipse(800, 220, 120, 70, WHITE)
    label_in(800, 220, 120, 70, "User", 20)
    s.ellipse(985, 190, 150, 120, WHITE)
    label_in(985, 190, 150, 120, "Model\ndelegates", 22)
    s.box(1252, 160, 190, 240, WHITE, width=1)
    s.box(1246, 154, 190, 240, WHITE, width=1)
    s.box(1240, 148, 190, 240, WHITE)
    s.text(1335, 158, "Server", 22, align="center", w=180)
    for i, (t, fill) in enumerate([("skill", YELLOW), ("task", BLUE), ("asks", ORANGE), ("files, UI", VIOLET)]):
        s.box(1256, 198 + i * 46, 158, 38, fill, width=1.5)
        label_in(1256, 198 + i * 46, 158, 38, t, 18)
    s.arrow([(920, 255), (985, 250)], both=True)
    s.arrow([(1135, 230), (1240, 230)])
    s.label(1160, 204, "a job", 15)
    s.arrow([(1240, 290), (1135, 275)], dashed=True, color=BLUE_INK)
    s.label(1148, 292, "result, later", 14, BLUE_INK)
    s.arrow([(1260, 148), (1260, 118), (860, 118), (860, 220)], dashed=True, color=ORANGE_INK)
    s.label(980, 96, "asks the user directly", 15, ORANGE_INK)
    s.arrow([(845, 290), (845, 450), (1335, 450), (1335, 388)], dashed=True, color=QUIET)
    s.label(1010, 456, "files go straight to the server", 15)
    s.box(1000, 330, 120, 80, YELLOW)
    strip(1010, 338, 100, "names")
    strip(1010, 366, 100, "results")
    s.text(1115, 528, "the model delegates, the server does the job", 18, QUIET, align="center", w=670)

    # What follows
    s.text(40, 590, "What follows", 22)
    chips = [("More servers,\nsame context", "tool search", GREEN), ("Long jobs run\nwithout the agent", "tasks", BLUE),
             ("Confirmations the\nmodel can't skip", "elicitation", ORANGE), ("Files skip\nthe context", "file uploads, apps", VIOLET),
             ("One server\nper company", "stateless, org-wide auth", GREY)]
    for i, (head, hint, fill) in enumerate(chips):
        x = 40 + i * 286
        s.box(x, 630, 270, 96, fill)
        label_in(x, 630, 270, 96, head, 20)
        s.text(x + 135, 734, hint, 14, QUIET, align="center", w=260)
    return s


SCENES = {
    "mcp-implications": mcp_implications,
    "mcp-update": mcp_update,
    "qa-results": qa_results,
    "mcp-features": mcp_features,
    "plugin-hooks-mcp": plugin_hooks_mcp,
    "data-model": data_model,
    "evolution": evolution,
    "replacement-routes": replacement_routes,
    "recall-paths": recall_paths,
    "code-check": code_check,
    "swe-bench-cl": swe_bench_cl,
    "capture-gate": capture_gate,
    "tool-hooks": tool_hooks,
    "memory-loop": memory_loop,
    "static-dynamic": static_dynamic,
    "elicitation": elicitation,
}

if __name__ == "__main__":
    for name, build in SCENES.items():
        print(build().save(HERE / f"{name}.excalidraw"))
