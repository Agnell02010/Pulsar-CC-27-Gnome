import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import Soup from 'gi://Soup?version=3.0';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {TogglePillTile, MediaSquareTile, CircleTile, SliderBar} from './controlCenter.js';
import {jiggle} from './jiggle.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

const NONE = Gio.DBusCallFlags.NONE;

// Folder with the MacOS-style icons (set in enable())
let ICON_DIR = '';
function symbol(name) {
    return Gio.icon_new_for_string(`${ICON_DIR}/${name}-symbolic.svg`);
}

// --- Laptop backlight: reads /sys and writes through logind
const BL_DIR = '/sys/class/backlight';
// The directory is scanned once: the panel used to enumerate /sys/class/backlight
// on every refresh, i.e. in the same frame in which it started to open.
let _backlight;
let _backlightScanned = false;
function findBacklight() {
    if (_backlightScanned)
        return _backlight;
    _backlightScanned = true;
    try {
        const en = Gio.File.new_for_path(BL_DIR).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const names = [];
        let info;
        while ((info = en.next_file(null)))
            names.push(info.get_name());
        en.close(null);
        _backlight = names[0] ?? null;
    } catch (e) {
        _backlight = null;
    }
    return _backlight;
}
function readInt(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return parseInt(new TextDecoder().decode(bytes).trim());
    } catch (e) {
        return null;
    }
}
function setBacklight(name, value) {
    Gio.DBus.system.call('org.freedesktop.login1', '/org/freedesktop/login1/session/auto',
        'org.freedesktop.login1.Session', 'SetBrightness',
        new GLib.Variant('(ssu)', ['backlight', name, value]), null,
        Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
            try {
                c.call_finish(r);
            } catch (e) {
                console.warn(`macos-cc: brightness not set: ${e}`);
            }
        });
}

function later(ms, fn) {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        fn();
        return GLib.SOURCE_REMOVE;
    });
}

// If the panel still sticks out on the right, increase this value (pixels).
const SHIFT_LEFT = 34;

/* ---------- D-Bus helpers ---------- */
function propGet(bus, name, path, iface, prop, cb) {
    bus.call(name, path, 'org.freedesktop.DBus.Properties', 'Get',
        new GLib.Variant('(ss)', [iface, prop]), GLib.VariantType.new('(v)'),
        NONE, -1, null, (c, r) => {
            try {
                cb(c.call_finish(r).get_child_value(0).get_variant().unpack());
            } catch (e) {
                cb(null);
            }
        });
}

function propSet(bus, name, path, iface, prop, variant) {
    bus.call(name, path, 'org.freedesktop.DBus.Properties', 'Set',
        new GLib.Variant('(ssv)', [iface, prop, variant]), null,
        NONE, -1, null, (c, r) => {
            try {
                c.call_finish(r);
            } catch (e) {
                console.warn(`macos-cc: Set ${prop} failed: ${e}`);
            }
        });
}

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

function findPlayer(cb) {
    Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
        'org.freedesktop.DBus', 'ListNames', null, GLib.VariantType.new('(as)'),
        NONE, -1, null, (c, r) => {
            try {
                const names = c.call_finish(r).deepUnpack()[0];
                cb(names.find(n => n.startsWith(MPRIS_PREFIX)) ?? null);
            } catch (e) {
                cb(null);
            }
        });
}

/* ---------- widget builders ---------- */
function icon(name, cls = '') {
    const props = {
        style_class: `mac-icon ${cls}`,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    };
    if (name.startsWith('mc:'))
        props.gicon = symbol(name.slice(3));
    else
        props.icon_name = name;
    return new St.Icon(props);
}

/* ---- Integration with the "Liquid Glass" extension ----
 * Liquid Glass (Toggles mode) only paints the glass on the GNOME widgets that
 * carry the `.quick-toggle` class. Our tiles are our own widgets
 * (mac-tile / mac-slider-tile) which do not exist for it, so they were never
 * "glassed". Here we tag the tiles with `quick-toggle` so that it recognises
 * them and spreads the glass over each one, keeping the look identical.
 *
 * Separate switches, so you can try or revert each group on its own
 * (set to false to go back to the no-glass behaviour). */
const LIQUID_GLASS_TOGGLES = true;   // wide tiles (Wi-Fi, Bluetooth, Night Light, Do Not Disturb)
const LIQUID_GLASS_SLIDERS = true;   // tiles with the sliders (Display, Sound)
const LIQUID_GLASS_MEDIA   = true;   // media player box
const LIQUID_GLASS_CIRCLES = true;   // the 4 round buttons (Stage, Mirror, Dark Mode, Screenshot)
function asGlassToggle(widget) {
    if (LIQUID_GLASS_TOGGLES)
        widget.add_style_class_name('quick-toggle');
    return widget;
}
function asGlassSlider(widget) {
    if (LIQUID_GLASS_SLIDERS)
        widget.add_style_class_name('quick-toggle');
    return widget;
}
function asGlassMedia(widget) {
    if (LIQUID_GLASS_MEDIA)
        widget.add_style_class_name('quick-toggle');
    return widget;
}
function asGlassCircle(widget) {
    if (LIQUID_GLASS_CIRCLES)
        widget.add_style_class_name('quick-toggle');
    return widget;
}

// String with which Liquid Glass clears the background of the widgets it
// recognises. It must match EXACTLY: when a widget already carries it in its
// own style, Liquid Glass skips it entirely (it never registers it, so it can
// no longer accidentally restore an old style on it). This protects the player
// album art, which would otherwise snap back to the previous track every time
// the colours are resampled.
const LG_OVERRIDE = 'background-color: transparent !important;';

/* ---------- language of the Control Center ----------
 * The visible texts follow the language of the PC: we read the session locale
 * (LC_ALL / LC_MESSAGES / LANG, as GNOME exposes it) and pick the translation
 * from the table below. When a language - or a single key - is missing, the
 * English text is used, so something is always shown.
 * No .po/.mo files to compile: the package stays a plain "install.sh". */
const STRINGS = {
    // key:  night       dnd                 display     sound     notPlaying              on        off
    en: {night: 'Night Shift', dnd: 'Do Not Disturb', display: 'Display', sound: 'Sound',
         notPlaying: 'Not Playing', on: 'On', off: 'Off', editControls: 'Edit Controls',
         focus: 'Focus'},
    it: {night: 'Luce notturna', dnd: 'Non disturbare', display: 'Schermo', sound: 'Audio',
         notPlaying: 'Non in riproduzione', on: 'Attivo', off: 'Non attivo',
         editControls: 'Modifica controlli', focus: 'Focus',
         onF: 'Attiva', offF: 'Non attiva'},          // "Luce notturna" is feminine
    fr: {night: 'Lumière nocturne', dnd: 'Ne pas déranger', display: 'Écran', sound: 'Son',
         notPlaying: 'Aucune lecture', on: 'Activé', off: 'Désactivé',
         onF: 'Activée', offF: 'Désactivée'},
    de: {night: 'Nachtlicht', dnd: 'Nicht stören', display: 'Bildschirm', sound: 'Ton',
         notPlaying: 'Keine Wiedergabe', on: 'Ein', off: 'Aus'},
    es: {night: 'Modo nocturno', dnd: 'No molestar', display: 'Pantalla', sound: 'Sonido',
         notPlaying: 'Sin reproducción', on: 'Activado', off: 'Desactivado'},
    pt: {night: 'Modo noturno', dnd: 'Não incomodar', display: 'Ecrã', sound: 'Som',
         notPlaying: 'Nada em reprodução', on: 'Ativado', off: 'Desativado'},
    'pt-br': {night: 'Modo noturno', dnd: 'Não incomodar', display: 'Tela', sound: 'Som',
         notPlaying: 'Nada em reprodução', on: 'Ativado', off: 'Desativado'},
    nl: {night: 'Nachtlicht', dnd: 'Niet storen', display: 'Scherm', sound: 'Geluid',
         notPlaying: 'Niets wordt afgespeeld', on: 'Aan', off: 'Uit'},
    pl: {night: 'Nocne światło', dnd: 'Nie przeszkadzać', display: 'Ekran', sound: 'Dźwięk',
         notPlaying: 'Nic nie jest odtwarzane', on: 'Włączone', off: 'Wyłączone'},
    ru: {night: 'Ночная подсветка', dnd: 'Не беспокоить', display: 'Экран', sound: 'Звук',
         notPlaying: 'Ничего не воспроизводится', on: 'Вкл.', off: 'Выкл.'},
    tr: {night: 'Gece ışığı', dnd: 'Rahatsız etmeyin', display: 'Ekran', sound: 'Ses',
         notPlaying: 'Çalınmıyor', on: 'Açık', off: 'Kapalı'},
    uk: {night: 'Нічне світло', dnd: 'Не турбувати', display: 'Екран', sound: 'Звук',
         notPlaying: 'Немає відтворення', on: 'Увімкнено', off: 'Вимкнено'},
    cs: {night: 'Noční osvětlení', dnd: 'Nerušit', display: 'Obrazovka', sound: 'Zvuk',
         notPlaying: 'Nic se nepřehrává', on: 'Zapnuto', off: 'Vypnuto'},
    hu: {night: 'Éjszakai fény', dnd: 'Ne zavarjanak', display: 'Képernyő', sound: 'Hang',
         notPlaying: 'Nincs lejátszás', on: 'Bekapcsolva', off: 'Kikapcsolva'},
    ro: {night: 'Lumina de noapte', dnd: 'Nu deranja', display: 'Ecran', sound: 'Sunet',
         notPlaying: 'Nicio redare', on: 'Pornit', off: 'Oprit',
         onF: 'Pornită', offF: 'Oprită'},
    el: {night: 'Νυχτερινή λειτουργία', dnd: 'Μην ενοχλείτε', display: 'Οθόνη', sound: 'Ήχος',
         notPlaying: 'Δεν αναπαράγεται', on: 'Ενεργό', off: 'Ανενεργό',
         onF: 'Ενεργή', offF: 'Ανενεργή'},
    sv: {night: 'Nattbelysning', dnd: 'Stör inte', display: 'Skärm', sound: 'Ljud',
         notPlaying: 'Spelas inte upp', on: 'På', off: 'Av'},
    da: {night: 'Nattlys', dnd: 'Forstyr ikke', display: 'Skærm', sound: 'Lyd',
         notPlaying: 'Afspilles ikke', on: 'Tændt', off: 'Slukket'},
    nb: {night: 'Nattlys', dnd: 'Ikke forstyrr', display: 'Skjerm', sound: 'Lyd',
         notPlaying: 'Spilles ikke', on: 'På', off: 'Av'},
    fi: {night: 'Yövalo', dnd: 'Älä häiritse', display: 'Näyttö', sound: 'Ääni',
         notPlaying: 'Ei toisteta', on: 'Päällä', off: 'Pois'},
    ja: {night: '夜間モード', dnd: 'おやすみモード', display: 'ディスプレイ', sound: 'サウンド',
         notPlaying: '再生していません', on: 'オン', off: 'オフ'},
    zh: {night: '夜览', dnd: '勿扰模式', display: '显示器', sound: '声音',
         notPlaying: '未在播放', on: '开', off: '关'},   // simplified (zh_TW included too)
    ko: {night: '야간 모드', dnd: '방해 금지', display: '디스플레이', sound: '사운드',
         notPlaying: '재생 중이 아님', on: '켬', off: '끔'},
    id: {night: 'Mode Malam', dnd: 'Jangan Ganggu', display: 'Layar', sound: 'Suara',
         notPlaying: 'Tidak Diputar', on: 'Aktif', off: 'Nonaktif'},
    vi: {night: 'Chế độ ban đêm', dnd: 'Không làm phiền', display: 'Màn hình', sound: 'Âm thanh',
         notPlaying: 'Không phát', on: 'Bật', off: 'Tắt'},
};

// 'it_IT.UTF-8' -> 'it'; Portuguese keeps its own entry for Brazil.
function detectLang() {
    try {
        const raw = (GLib.get_language_names()[0] || 'en').toLowerCase();
        if (raw.startsWith('pt_br') || raw.startsWith('pt-br'))
            return 'pt-br';
        const base = raw.split(/[._-]/)[0];       // it_IT.UTF-8 -> it
        if (STRINGS[base])
            return base;
        const two = base.slice(0, 2);             // zh_CN -> zh
        return STRINGS[two] ? two : 'en';
    } catch (e) {
        return 'en';
    }
}
const UI_LANG = detectLang();


// Helpers bridge for pannelli.js (view-swap panels)
const HELPERS = {
    global: {St, Clutter, Gio, GLib, Main},
    icon,
    symbol,
    pivot,
    bindPress,
    pressDown,
    pressUp,
    pop,
    animOn,
    launch,
    getAnim: () => _anim,
    loadAnim,
    ensureAnimFile,
    asGlassToggle,
    asGlassCircle,
    asGlassSlider,
    setOn,
    wideTile,
    circleButton,
    sliderTile,
    STRINGS,
    tr,
    UI_LANG,
};
// Text in the language of the PC. Gendered variants (onF/offF) fall back to
// on/off, and any missing key falls back to English.
function tr(key) {
    const dict = STRINGS[UI_LANG] || STRINGS.en;
    const base = key.endsWith('F') ? key.slice(0, -1) : key;
    return dict[key] ?? dict[base] ?? STRINGS.en[key] ?? STRINGS.en[base] ?? key;
}

/* ---------- animations (MacOS / Liquid Glass style) ----------
 * NOTE: St (the GNOME CSS engine) does NOT support CSS transitions
 * (I verified this in st-theme-node.c: neither "transition" nor "animation"
 * exist), so every animation has to be written in JS with actor.ease().
 *
 * Durations and strengths live in ~/.config/pulsar-cc/animazione.json, which is
 * RE-READ every time the Control Center opens: to tweak a number just edit that
 * file and reopen the panel, NO logout needed.
 * The file is created automatically on first run. */
const ANIM_PATH = GLib.build_filenamev([
    GLib.get_user_config_dir(), 'pulsar-cc', 'animazione.json']);

const ANIM_DEFAULT = {
    enabled: true,

    // The tiles' own cascade on open: set enter to false and the tiles simply
    // sit there while the panel opens.
    enter: true,

    // Open: the tiles arrive in a cascade when you open the panel.
    // The arrival has two phases: first they overshoot the final
    // size a little (enterOvershoot), then they settle -> "liquid" effect.
    enterBase: 0,         // initial delay (ms)
    enterStep: 14,        // delay between two consecutive tiles (ms)
    enterDuration: 240,   // arrival duration (ms)
    enterSettle: 80,      // unused since the per-tile jiggle is the settle
    enterScale: 0.94,     // starting scale (1 = fade only)
    enterRise: 26,        // how many px above their place they come from
    enterOvershoot: 1.02, // unused: the jiggle overshoots

    // Press: it compresses the MOMENT you press (not on release) and comes
    // back up with a soft bounce.
    pressScale: 0.92,     // how much it compresses
    pressSquash: 0.06,    // extra vertical squash (0 = uniform)
    pressDown: 90,        // time to compress (ms)
    pressUp: 260,         // time to come back up (ms)
    pressOvershoot: 1.02, // comes back slightly past the final size

    // Extra "activation" spring, right on the click: the widget rises to
    // popScale and settles back. 1.0 = off. On the pills the spring moves the
    // WHOLE pill: the bubble is never animated on its own (no double bounce).
    popScale: 1.0,
    popDown: 110,
    popUp: 230,

    // Play/pause: crossfade of the glyph
    iconOut: 80,
    iconIn: 200,

    // Sliders: they lift slightly while you drag them
    sliderLift: 1.02,
    sliderUp: 140,
    sliderDown: 240,

    // The whole panel wobbles for a moment when it opens (the same jiggle the
    // GTK buttons have: it overshoots and settles, with the two axes slightly
    // out of step). Peak deviation in scale units: 0.05 = 5%, 0 = off.
    jiggle: 0.05,
};

const ANIM_PREVIOUS_DEFAULT = {
    // The first jiggle was 1.8%: measured in a live shell, and invisible. A
    // file still carrying that value is upgraded; any other value is yours.
    jiggle: 0.018,
    enterBase: 20,
    enterStep: 20,
    enterDuration: 280,
    enterSettle: 150,
    pressSquash: 0.045,   // a wetter press now, so the old value is upgraded
};

let _anim = {...ANIM_DEFAULT};

// (Re)reads the parameters from the file. Called every time the panel opens.
function loadAnim() {
    _anim = {...ANIM_DEFAULT};
    try {
        const [, bytes] = GLib.file_get_contents(ANIM_PATH);
        const json = JSON.parse(new TextDecoder().decode(bytes));
        let migrated = false;
        for (const k of Object.keys(ANIM_DEFAULT)) {
            // A knob added by a later version: written into the file, so it can
            // be edited like all the others.
            if (!(k in json)) {
                json[k] = ANIM_DEFAULT[k];
                migrated = true;
            }
            // Only values of the same type are accepted: a typo cannot break anything.
            if (typeof json[k] !== typeof ANIM_DEFAULT[k])
                continue;
            if (Object.prototype.hasOwnProperty.call(ANIM_PREVIOUS_DEFAULT, k) &&
                json[k] === ANIM_PREVIOUS_DEFAULT[k]) {
                json[k] = ANIM_DEFAULT[k];
                migrated = true;
            }
            _anim[k] = json[k];
        }
        if (migrated) {
            try {
                GLib.file_set_contents(ANIM_PATH, `${JSON.stringify(json, null, 4)}\n`);
            } catch (e) {
                console.warn(`macos-cc: cannot migrate ${ANIM_PATH}: ${e}`);
            }
        }
    } catch (e) {
        // Missing or malformed file: the defaults stay in place.
    }
    return _anim;
}

// Creates the config file if it does not exist (never overwrites your changes).
function ensureAnimFile() {
    try {
        if (GLib.file_test(ANIM_PATH, GLib.FileTest.EXISTS))
            return;
        GLib.mkdir_with_parents(GLib.path_get_dirname(ANIM_PATH), 0o755);
        const body = Object.entries(ANIM_DEFAULT)
            .map(([k, v]) => `    "${k}": ${JSON.stringify(v)}`)
            .join(',\n');
        GLib.file_set_contents(ANIM_PATH, `{\n${body}\n}\n`);
    } catch (e) {
        console.warn(`macos-cc: cannot create ${ANIM_PATH}: ${e}`);
    }
}

// Centre of rotation for a scale (without it, scaling starts from the top
// left corner). It is set once, when the widget is built.
function pivot(a) {
    try {
        a.set_pivot_point(0.5, 0.5);
    } catch (e) { /* ignore */ }
}

// General rule: no animations when they are switched off.
function animOn(a) {
    return !!a && _anim.enabled;
}

/* The wobble of one piece as it lands in the opening cascade. No two pieces
 * land the same way: a 70px circle rings quicker and a little stronger than the
 * full-width slider, and three strengths alternate down the cascade, so a row
 * never repeats the beat of the one above it. All of it comes from the piece's
 * own size and its place in the cascade, never from a random number: the same
 * layout always opens the same way. */
function entryJiggle(a, i) {
    let w = 70;
    let h = 70;
    try {
        w = Math.max(1, a.width);
        h = Math.max(1, a.height);
    } catch (e) { /* not laid out yet: a round block's size */ }
    // 0 for a round block, 1 for the full-width slider: the big glass has more
    // to move, so it oscillates slower and less far.
    const heavy = Math.max(0, Math.min(1, (Math.hypot(w, h) - 100) / 220));
    const beat = i % 3;
    return {
        amp: _anim.jiggle * (0.82 + 0.12 * beat + 0.20 * (1 - heavy)),
        cross: 0.38 + 0.10 * beat,
        response: 0.24 + 0.13 * heavy + 0.035 * beat,
        damping: 0.27 + 0.05 * beat,
        swap: true,
    };
}

/* Press. Every sequence ALWAYS ends at scale 1: so even if two animations
 * overlap, the final result is always correct. */

/* Where the finger is, as the pivot of the squeeze. The glass dents under the
 * pointer instead of shrinking around its own middle: the near edge barely
 * moves, the far side comes in, and the shape reads as a soft material being
 * pushed. Clamped so a press on the very border cannot collapse one corner. */
function fingerPivot(a) {
    try {
        const [x, y] = global.get_pointer();
        const [ax, ay] = a.get_transformed_position();
        if (!Number.isFinite(ax) || !Number.isFinite(ay))
            return [0.5, 0.5];
        const w = Math.max(1, a.width);
        const h = Math.max(1, a.height);
        return [
            Math.min(0.82, Math.max(0.18, (x - ax) / w)),
            Math.min(0.82, Math.max(0.18, (y - ay) / h)),
        ];
    } catch (e) {
        return [0.5, 0.5];
    }
}

function pressDown(a) {
    if (!animOn(a))
        return;
    a._macPressed = true;
    a._macPopSyncPending = false;   // new interaction: the next click may spring
    try {
        const [px, py] = fingerPivot(a);
        a.set_pivot_point(px, py);
        a._macPressPivot = [px, py];
    } catch (e) { /* not on the stage yet */ }
    try {
        a.ease({
            scale_x: _anim.pressScale,
            // A touch more squashed vertically: that is what makes the
            // press feel "liquid" rather than a plain resize.
            scale_y: _anim.pressScale - _anim.pressSquash,
            duration: _anim.pressDown,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    } catch (e) { /* actor already destroyed */ }
}

function pressUp(a) {
    if (!animOn(a))
        return;
    a._macPressed = false;
    const half = Math.max(1, Math.round(_anim.pressUp / 2));
    const over = _anim.pressOvershoot;
    const rest = () => {
        // Back to the centre for everything that comes next: the entrance
        // cascade, the jiggle and the morph all scale about the middle.
        try {
            a.set_pivot_point(0.5, 0.5);
            a._macPressPivot = null;
        } catch (e) { /* gone */ }
    };
    try {
        a.ease({
            // It comes back wider than it is tall: the material is elastic, it
            // does not spring back on both axes at the same instant.
            scale_x: over,
            scale_y: 1 + (over - 1) * 0.55,
            duration: half,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => a.ease({
                scale_x: 1,
                scale_y: 1,
                duration: Math.max(1, _anim.pressUp - half),
                mode: Clutter.AnimationMode.EASE_OUT_SINE,
                onComplete: rest,
            }),
        });
    } catch (e) { /* actor already destroyed */ }
}

// Wires a button: it compresses the MOMENT you press it and comes back when
// you release. St.Button exposes the "pressed" property (driven by a
// ClutterPressGesture, so it also covers touch and keyboard) and notifies when
// it changes: that is exactly the instant of the press, not the release.
// "w" receives the press, "target" is the one that animates (for the pills:
// you press the bubble, the whole pill compresses).
function bindPress(w, target = w) {
    if (!(w instanceof St.Button))
        return;
    w.connect('notify::pressed', () => {
        if (w.pressed)
            pressDown(target);
        else
            pressUp(target);
    });
}

// "Activation" spring of a widget. It starts from wherever the actor currently
// is (usually the pressed size), rises up to popScale and settles back to 1.0:
// ONE continuous motion, with no stop at the base size in between.
// It is started by the CLICK, so it begins exactly at the release instant, and
// the state sync that follows (the D-Bus answer) is recognised as its "echo"
// thanks to _macPopSyncPending: that way the spring never plays twice.
function pop(a) {
    // popScale 1 = off
    if (_anim.popScale === 1 || !animOn(a))
        return;
    if (a._macEntering)   // do not fight the entrance cascade
        return;
    try {
        a.ease({
            scale_x: _anim.popScale,
            scale_y: _anim.popScale,
            duration: _anim.popDown,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => a.ease({
                scale_x: 1,
                scale_y: 1,
                duration: _anim.popUp,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            }),
        });
    } catch (e) { /* actor already destroyed */ }
}

// Wide tile with an icon circle (toggle) and a text area (menu)
/* ---------- the gliding slider ----------
 * When the system reports a value (media keys, another app, the brightness
 * daemon) the bar glides to it on a short ease out instead of teleporting —
 * the macOS feel: the control keeps moving with you. While the user holds the
 * handle, their hand owns the value, so a glide that starts mid-grip is
 * cancelled. */
const GLIDE_MS = 190;
function glideTo(slider, to) {
    if (Math.abs(to - slider.value) < 0.001)
        return;
    const end = Math.max(0, Math.min(1, to));
    if (!animOn(slider) || slider._dragging) {
        slider.value = end;
        return;
    }
    if (slider._glideId) {
        GLib.source_remove(slider._glideId);
        slider._glideId = 0;
    }
    const from = slider.value;
    const t0 = GLib.get_monotonic_time() / 1000;
    slider._glideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
        slider._glideId = 0;
        const p = Math.min((GLib.get_monotonic_time() / 1000 - t0) / GLIDE_MS, 1);
        slider.value = from + (end - from) * (1 - Math.pow(1 - p, 3));
        if (p >= 1)
            return GLib.SOURCE_REMOVE;
        return GLib.SOURCE_CONTINUE;
    });
}

function wideTile(iconName, title, subtitle, extraClass, onToggle, onMenu) {
    // The pill is TogglePillTile: a Cairo squircle of 192x89 with the option
    // circle (46px) at cx=43 and the 46px-tall text block starting at x=76.
    const tile = asGlassToggle(new TogglePillTile({
        title,
        subtitle,
        extraClass,
        icon: icon(iconName),
    }));

    // As on iOS: the ICON DISC is the switch, and every other part of the pill
    // opens the tile's own sheet. Both compress the whole pill, not just the
    // part you hit.
    bindPress(tile.bubble, tile);
    tile.bubble.connect('clicked', () => {
        tile._macPopSyncPending = true;   // the following sync is the echo
        pop(tile);
        onToggle?.();
    });
    bindPress(tile.textBtn, tile);
    tile.textBtn.connect('clicked', () => onMenu?.(tile));

    /* Everything else in the pill (the margins, the space around the disc, the
     * gaps beside the text) is not a control, so the press falls through to the
     * tile itself: that is the "press anywhere" of iOS. A press that travels is
     * a pull, not a tap — the same 6px threshold the pull uses — so dragging the
     * pod does not open the sheet when you let go. */
    let downX = 0;
    let downY = 0;
    tile.connect('button-press-event', (_a, ev) => {
        const [x, y] = ev.get_coords();
        downX = x;
        downY = y;
        pressDown(tile);
        return Clutter.EVENT_PROPAGATE;
    });
    tile.connect('button-release-event', (_a, ev) => {
        const [x, y] = ev.get_coords();
        pressUp(tile);
        if (Math.hypot(x - downX, y - downY) > 8)
            return Clutter.EVENT_PROPAGATE;
        onMenu?.(tile);
        return Clutter.EVENT_STOP;
    });

    tile._sub = tile.subLabel;
    tile._bubble = tile.bubble;
    tile._textBtn = tile.textBtn;
    pivot(tile);
    return tile;
}

function circleButton(iconName, extraClass, onClick) {
    const tile = asGlassCircle(new CircleTile({icon: icon(iconName), extraClass}));
    bindPress(tile.button, tile);
    // The activation spring starts at the release instant, instead of waiting
    // for the D-Bus state sync to come back.
    tile.button.connect('clicked', () => {
        tile._macPopSyncPending = true;
        pop(tile);
        onClick?.();
    });
    pivot(tile);
    return tile;
}

function setOn(widget, on, popTarget = widget) {
    const was = widget.has_style_pseudo_class('checked');
    if (on)
        widget.add_style_pseudo_class('checked');
    else
        widget.remove_style_pseudo_class('checked');
    // The Cairo outline paints its own "on" state.
    widget.setOn?.(on);
    // Wide tiles pass the whole pill as popTarget: their bubble is a plain
    // St.Button, so its PodShape (tile.shape) is what must learn the state.
    // Without this the bubble disc stayed grey on an enabled Wi-Fi.
    if (popTarget !== widget)
        popTarget.shape?.setOn?.(on);
    // Only when the state REALLY changed: no pop on every sync. popTarget is
    // the whole pill on the wide tiles (the bubble is only its indicator).
    if (was === on)
        return;
    if (popTarget._macPopSyncPending) {
        popTarget._macPopSyncPending = false;   // echo of the click: already sprung
        return;
    }
    pop(popTarget);
}

function launch(cmd) {
    try {
        Gio.AppInfo.create_from_commandline(cmd, null, Gio.AppInfoCreateFlags.NONE).launch([], null);
    } catch (e) {
        console.warn(`macos-cc: cannot start ${cmd}: ${e}`);
    }
}

function sliderTile(title, lowIcon, highIcon, onTrail) {
    const slider = new Slider(0.5);
    slider.x_expand = true;
    slider.y_align = Clutter.ActorAlign.CENTER;
    const trail = onTrail ? new St.Button({
        style_class: 'mac-airplay',
        can_focus: true,
        reactive: true,
        child: icon('mc:airplay', 'mac-small'),
    }) : null;
    const bar = new SliderBar({
        title,
        lowIcon: icon(lowIcon, 'mac-small'),
        highIcon: icon(highIcon, 'mac-small'),
        slider,
        trail,
    });

    if (onTrail) {
        bindPress(trail);
        trail.connect('clicked', () => onTrail());
    }

    // While you drag, the whole bar lifts a little and settles back on release.
    slider.connect('drag-begin', () => {
        if (slider._glideId) {
            GLib.source_remove(slider._glideId);
            slider._glideId = 0;
        }
        slider._dragging = true;
        if (!animOn(bar))
            return;
        bar.ease({
            scale_x: _anim.sliderLift,
            scale_y: _anim.sliderLift,
            duration: _anim.sliderUp,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    });
    slider.connect('drag-end', () => {
        slider._dragging = false;
        if (!_anim.enabled)
            return;
        bar.ease({
            scale_x: 1,
            scale_y: 1,
            duration: _anim.sliderDown,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    });

    bar.slider = slider;
    return asGlassSlider(bar);
}

/* ---------- extension ---------- */
export default class MacControlCentre extends Extension {
    async enable() {
        ICON_DIR = `${this.path}/icons`;
        this._qs = Main.panel.statusArea.quickSettings;
        this._ids = [];
        this._artUrl = null;
        this._building = false;
        this._openGen = 0;      // invalidates the pending animation timers
        this._enterActors = [];
        ensureAnimFile();       // creates ~/.config/pulsar-cc/animazione.json
        this._pan = null;
        try {
            const dir = this.path;
            const uri = Gio.File.new_for_path(GLib.build_filenamev([dir, 'pannelli.js'])).get_uri();
            const mod = await import(`${uri}?v=${Date.now()}`);
            this._pan = mod.crea(this, HELPERS);
        } catch (e) {
            console.warn(`macos-cc: pannelli.js not loaded: ${e}`);
            this._pan = null;
        }

        this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        try {
            this._colorSettings = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.plugins.color'});
        } catch (e) {
            this._colorSettings = null;
        }

        this._buildPanel();
        // Marks the built-in gliding sliders (fresh extension.js): pannelli.js
        // looks for this marker, so its own glide hook stays off and the two
        // never fight over the same bar.
        this._hasGlide = true;

        // Removes the original Quick Settings content from the menu.
        // IMPORTANT: Liquid Glass keeps a private glass host actor inside this
        // very box (name 'liquid-glass-toggle-host') and re-asserts it as the
        // bottom-most child every frame. If we remove it, that actor's parent no
        // longer matches the box and the extension spams
        // `clutter_actor_set_child_below_sibling` assertion failures, which kills
        // the glass for the WHOLE menu. So we must leave that one alone.
        const box = this._qs.menu.box;
        this._removed = [];
        const kids = box.get_children();
        kids.forEach((child, i) => {
            if (child === this._panel)
                return;
            let cname = '';
            try { cname = (child.get_name && child.get_name()) || child.name || ''; } catch (e) {}
            let cctor = '';
            try { cctor = (child.constructor && child.constructor.name) || ''; } catch (e) {}
            if (cname === 'liquid-glass-toggle-host' || cctor === 'LayoutOpaqueActor')
                return;
            this._removed.push([child, i]);
            box.remove_child(child);
        });

        try {
            this._qs.menu.actor.translation_x = -SHIFT_LEFT;
        } catch (e) {
            console.warn(`macos-cc: shift failed: ${e}`);
        }

        this._ids.push([this._qs.menu, this._qs.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                // First the cascading entrance, on its own.
                this._startEntrance();
                // The state sync (D-Bus, /sys, the mixer, MPRIS) used to run in
                // the very frame in which the panel started to open, and it is
                // what made the first 100-200 ms of the animation stutter.
                // A few frames later it is invisible: the tiles are already
                // arriving and the values land well before the cascade ends.
                later(140, () => {
                    if (!this._panel || !this._qs?.menu?.isOpen)
                        return;
                    this._refresh();
                });
            } else {
                this._pan?.close();
            }
        })]);
        // Refreshes play/pause and the title as soon as the player changes state
        this._subs = [
            Gio.DBus.session.signal_subscribe(null, 'org.freedesktop.DBus.Properties',
                'PropertiesChanged', MPRIS_PATH, null, Gio.DBusSignalFlags.NONE,
                () => this._refreshMedia()),
            Gio.DBus.session.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus',
                'NameOwnerChanged', null, null, Gio.DBusSignalFlags.NONE,
                () => later(200, () => this._refreshMedia())),
        ];
        this._refresh();
    }

    disable() {
        this._openGen = (this._openGen ?? 0) + 1;   // stops the pending timers
        for (const id of this._subs ?? [])
            Gio.DBus.session.signal_unsubscribe(id);
        this._subs = [];
        for (const [obj, id] of this._ids ?? [])
            obj.disconnect(id);
        this._ids = [];
        this._pan?.destroy();
        this._pan = null;
        this._panel?.destroy();
        this._panel = null;
        try {
            this._qs.menu.actor.translation_x = 0;
        } catch (e) { /* ignore */ }
        for (const [child, i] of this._removed ?? [])
            this._qs.menu.box.insert_child_at_index(child, i);
        this._removed = [];
        this._ifaceSettings = this._notifSettings = this._colorSettings = null;
        this._mixer = null;
    }

    /* Cascading entrance of the tiles when the panel opens.
     * The container (the "box pointer") already runs its own 150 ms animation
     * (fade + scale 0.96), so we do NOT touch it here: we only add the cascade
     * of the individual widgets, which is what MacOS does. */

    _openPanel(kind, anchor) {
        if (this._pan?.open(kind, anchor))
            return true;
        const fallback = {
            wifi: 'gnome-control-center wifi',
            bluetooth: 'gnome-control-center bluetooth',
            sound: 'gnome-control-center sound',
            display: 'gnome-control-center display',
            focus: 'gnome-control-center notifications',
        }[kind];
        this._qs.menu.close();
        if (fallback) launch(fallback);
        return false;
    }

    _startEntrance() {
        loadAnim();
        const gen = ++this._openGen;
        const list = this._enterActors ?? [];

        if (!_anim.enabled || _anim.enter === false) {
            for (const a of list) {
                if (!a)
                    continue;
                a._macEntering = false;
                a._macPressed = false;
                try {
                    a.remove_all_transitions();
                    a.opacity = 255;
                    a.scale_x = 1;
                    a.scale_y = 1;
                    a.translation_y = 0;
                } catch (e) { /* ignore */ }
            }
            return;
        }

        /* iPhone-style cascade: every piece falls in from above, one after the
         * other from the top row downwards (the order of _enterActors is left
         * to right, top to bottom), and EACH piece does its own jiggle the
         * moment it lands — so the top one wobbles first. Nothing is animated at
         * panel level: a single wobble on the whole box made every tile move
         * together, which read as "they all dance". */
        list.forEach((a, i) => {
            if (!a)
                return;
            a._macEntering = true;
            a._macPressed = false;   // the panel was closed while it was pressed
            try {
                a.remove_all_transitions();
                a.opacity = 0;
                // Small and high up, then down into place: the piece travels,
                // it does not grow out of its own middle.
                a.scale_x = _anim.enterScale;
                a.scale_y = _anim.enterScale;
                a.translation_y = -_anim.enterRise;
            } catch (e) {
                a._macEntering = false;
                return;
            }
            later(_anim.enterBase + i * _anim.enterStep, () => {
                if (this._openGen !== gen || !this._panel)
                    return;
                a.ease({
                    // "opacity" first: the onComplete is bound to the first
                    // property, and opacity is the only one that no other
                    // animation touches, so _macEntering is always cleared
                    // (even if you press a tile in the meantime).
                    opacity: 255,
                    scale_x: 1,
                    scale_y: 1,
                    translation_y: 0,
                    duration: _anim.enterDuration,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => {
                        a._macEntering = false;
                        // Pressed while landing: the press owns the scale now.
                        if (a._macPressed)
                            return;
                        // Landed: the wobble IS the bounce of the arrival, and
                        // it belongs to this piece only — with its own strength
                        // and its own beat, so the panel does not pulse as one.
                        if (_anim.jiggle > 0) {
                            try {
                                jiggle(a, entryJiggle(a, i));
                            } catch (e) { /* ignore */ }
                        }
                    },
                });
            });
        });
    }

    _buildPanel() {
        const panel = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'mac-cc'});
        this._panel = panel;

        /* Top block: Wi-Fi + Bluetooth on the left (2 pills = 147, exactly the
           height of the player), the player on the right. The Night Shift pill
           used to be stacked here too, which made this block 68px taller than
           the player and broke every proportion below it. */
        const top = new St.BoxLayout({style_class: 'mac-row'});
        const left = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'mac-col mac-left-col'});
        const right = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'mac-col mac-right-col'});

        this._wifi = wideTile('mc:wifi', 'Wi-Fi', '', '', 
            () => this._toggleWifi(), 
            (anchor) => this._openPanel('wifi', anchor)
        );
        this._bt = wideTile('mc:bluetooth', 'Bluetooth', '', '', 
            () => this._toggleBt(), 
            (anchor) => this._openPanel('bluetooth', anchor)
        );
        left.add_child(this._wifi);
        left.add_child(this._bt);

        this._mediaTile = this._buildMedia();
        right.add_child(this._mediaTile);

        top.add_child(left);
        top.add_child(right);
        panel.add_child(top);

        /* Row: Night Shift pill on the left, Stage + Mirror circles on the right. */
        const row3 = new St.BoxLayout({style_class: 'mac-row'});
        this._night = wideTile('mc:sun-horizon', tr('night'), '', '', 
            () => this._toggleNight(), 
            (anchor) => this._openPanel('display', anchor)
        );
        row3.add_child(this._night);
        const pair = new St.BoxLayout({style_class: 'mac-row mac-row-circles'});
        this._stage = circleButton('mc:stage', '', () => {
            this._qs.menu.close();
            Main.overview.toggle();
        });
        pair.add_child(this._stage);
        this._mirror = circleButton('mc:mirror', '', () => {
            this._qs.menu.close();
            launch('gnome-control-center display');
        });
        pair.add_child(this._mirror);
        row3.add_child(pair);
        panel.add_child(row3);

        /* Row: dark mode, screenshot, Do Not Disturb */
        const row4 = new St.BoxLayout({style_class: 'mac-row'});
        const circles = new St.BoxLayout({style_class: 'mac-row mac-row-circles'});
        
        // Fixed mac-blue removed, :checked is used instead
        this._dark = circleButton('mc:contrast', '', () => this._toggleDark());
        circles.add_child(this._dark);
        this._shot = circleButton('mc:screenshot', '', () => {
            this._qs.menu.close();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                Main.screenshotUI.open();
                return GLib.SOURCE_REMOVE;
            });
        });
        circles.add_child(this._shot);
        this._dnd = wideTile('mc:moon', tr('focus'), '', 'mac-focus', 
            () => this._toggleDnd(), 
            (anchor) => this._openPanel('focus', anchor)
        );
        row4.add_child(circles);
        row4.add_child(this._dnd);
        panel.add_child(row4);

        /* Sliders */
        this._display = sliderTile(tr('display'), 'mc:sun-min', 'mc:sun-max');
        this._sound = sliderTile(tr('sound'), 'mc:speaker-low', 'mc:speaker-high', () => {
            this._qs.menu.close();
            launch('gnome-control-center sound');
        });
        panel.add_child(this._display);
        panel.add_child(this._sound);

        /* "Edit Controls", like the reference's bottom capsule. */
        const editRow = new St.BoxLayout({
            style_class: 'mac-edit-row',
            x_align: Clutter.ActorAlign.CENTER,
        });
        const editBtn = new St.Button({
            style_class: 'mac-edit-controls',
            can_focus: true,
            reactive: true,
            child: new St.Label({text: tr('editControls'), style_class: 'mac-edit-label'}),
        });
        editBtn.connect('clicked', () => {
            this._qs.menu.close();
            launch('gnome-control-center');
        });
        editRow.add_child(editBtn);
        panel.add_child(editRow);

        this._display.slider.connect('notify::value', () => {
            if (this._building)
                return;
            const v = this._display.slider.value;
            const bl = findBacklight();
            const max = bl ? readInt(`${BL_DIR}/${bl}/max_brightness`) : null;
            if (bl && max) {
                setBacklight(bl, Math.max(1, Math.round(v * max)));
                return;
            }
            propSet(Gio.DBus.session, 'org.gnome.SettingsDaemon.Power',
                '/org/gnome/SettingsDaemon/Power',
                'org.gnome.SettingsDaemon.Power.Screen', 'Brightness',
                new GLib.Variant('i', Math.round(v * 100)));
        });
        this._sound.slider.connect('notify::value', () => {
            if (this._building)
                return;
            try {
                const sink = this._mixer.get_default_sink();
                sink.volume = this._sound.slider.value * this._mixer.get_vol_max_norm();
                sink.push_volume();
            } catch (e) {
                console.warn(`macos-cc: volume: ${e}`);
            }
        });

        // Order in which the widgets enter when you open the panel: left to
        // right, top to bottom (like MacOS does).
        this._enterActors = [
            this._wifi, this._bt, this._mediaTile,
            this._night, this._stage, this._mirror,
            this._dark, this._shot, this._dnd,
            this._display, this._sound, editBtn,
        ];
        for (const a of this._enterActors)
            pivot(a);

        this._qs.menu.box.add_child(panel);
    }

    _buildMedia() {
        const tile = asGlassMedia(new MediaSquareTile());
        this._art = tile.art;
        this._mediaTitle = tile.titleLabel;
        this._mediaSub = tile.subLabel;
        this._mediaTitle.text = tr('notPlaying');

        // The three buttons go into the tile's centred, bottom-anchored row.
        const mk = (name, method) => {
            const b = new St.Button({
                style_class: 'mac-media-button',
                child: new St.Icon({gicon: symbol(name), style_class: 'mac-media-icon'}),
                can_focus: true,
            });
            pivot(b);
            bindPress(b);
            b.connect('clicked', () => {
                findPlayer(p => {
                    if (!p)
                        return;
                    Gio.DBus.session.call(p, MPRIS_PATH, PLAYER_IFACE, method, null, null,
                        NONE, -1, null, () => later(150, () => this._refreshMedia()));
                });
            });
            return b;
        };

        this._playBtn = mk('play', 'PlayPause');
        pivot(this._playBtn.child);
        tile.controls.add_child(mk('rewind', 'Previous'));
        tile.controls.add_child(this._playBtn);
        tile.controls.add_child(mk('forward', 'Next'));

        pivot(tile);
        return tile;
    }

    // Shows the album art (local file or image downloaded from the internet)
    _setArt(url) {
        if (url === this._artUrl)
            return;
        this._artUrl = url;
        if (!url) {
            this._art.set_style(LG_OVERRIDE);
            return;
        }
        const apply = path => {
            if (this._artUrl !== url || !this._panel)
                return;
            // background-size = exact size of the box (38x38, see CSS): this way
            // the image fills the box and its border-radius (11px) can crop it
            // with rounded corners (if it were any smaller the inner corners of
            // the image would stay square).
            this._art.set_style(`${LG_OVERRIDE} background-image: url("file://${path}"); background-size: 38px 38px;`);
        };
        if (url.startsWith('file://')) {
            apply(decodeURIComponent(url.slice(7)));
        } else if (url.startsWith('http')) {
            const sum = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, url, -1);
            const cache = GLib.build_filenamev([GLib.get_user_cache_dir(), `macos-cc-${sum}.jpg`]);
            if (GLib.file_test(cache, GLib.FileTest.EXISTS)) {
                apply(cache);
                return;
            }
            try {
                const session = new Soup.Session();
                const msg = Soup.Message.new('GET', url);
                session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
                    try {
                        const bytes = sess.send_and_read_finish(res);
                        if (msg.get_status() === Soup.Status.OK) {
                            GLib.file_set_contents(cache, bytes.get_data());
                            apply(cache);
                        }
                    } catch (e) {
                        console.warn(`macos-cc: album art not downloaded: ${e}`);
                    }
                });
            } catch (e) {
                console.warn(`macos-cc: album art: ${e}`);
            }
        }
    }

    /* ---------- actions ---------- */
    _toggleWifi() {
        propGet(Gio.DBus.system, 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
            'org.freedesktop.NetworkManager', 'WirelessEnabled', v => {
                if (v === null)
                    return;
                propSet(Gio.DBus.system, 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
                    'org.freedesktop.NetworkManager', 'WirelessEnabled', new GLib.Variant('b', !v));
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                    this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
            });
    }

    _toggleBt() {
        const args = ['org.bluez', '/org/bluez/hci0', 'org.bluez.Adapter1', 'Powered'];
        propGet(Gio.DBus.system, ...args.slice(0, 3), args[3], v => {
            if (v === null)
                return;
            propSet(Gio.DBus.system, ...args, new GLib.Variant('b', !v));
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this._refresh();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _toggleNight() {
        if (!this._colorSettings)
            return;
        this._colorSettings.set_boolean('night-light-enabled',
            !this._colorSettings.get_boolean('night-light-enabled'));
        this._refresh();
    }

    _toggleDark() {
        const dark = this._ifaceSettings.get_string('color-scheme') === 'prefer-dark';
        this._ifaceSettings.set_string('color-scheme', dark ? 'default' : 'prefer-dark');
        this._refresh();
    }

    _toggleDnd() {
        this._notifSettings.set_boolean('show-banners', !this._notifSettings.get_boolean('show-banners'));
        this._refresh();
    }

    /* ---------- state sync ---------- */
    _refresh() {
        this._building = true;

        propGet(Gio.DBus.system, 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
            'org.freedesktop.NetworkManager', 'WirelessEnabled', on => {
                setOn(this._wifi._bubble, !!on, this._wifi); // Uses _bubble instead of the whole tile!
                // The reference shows the network name, not a plain "On".
                if (!on) {
                    this._wifi._sub.text = tr('off');
                    return;
                }
                this._wifi._sub.text = tr('on');
                propGet(Gio.DBus.system, 'org.freedesktop.NetworkManager',
                    '/org/freedesktop/NetworkManager', 'org.freedesktop.NetworkManager',
                    'PrimaryConnection', primary => {
                        if (!primary || !this._wifi)
                            return;
                        propGet(Gio.DBus.system, 'org.freedesktop.NetworkManager', primary,
                            'org.freedesktop.NetworkManager.Connection.Active', 'Id', id => {
                                if (id)
                                    this._wifi._sub.text = id;
                            });
                    });
            });
        propGet(Gio.DBus.system, 'org.bluez', '/org/bluez/hci0', 'org.bluez.Adapter1', 'Powered', on => {
            setOn(this._bt._bubble, !!on, this._bt);
            this._bt._sub.text = on ? tr('on') : tr('off');
        });

        const night = this._colorSettings?.get_boolean('night-light-enabled') ?? false;
        setOn(this._night._bubble, night, this._night);
        this._night._sub.text = night ? tr('onF') : tr('offF');

        const dnd = !this._notifSettings.get_boolean('show-banners');
        setOn(this._dnd._bubble, dnd, this._dnd);
        this._dnd._sub.text = dnd ? tr('on') : tr('off');
        
        // Syncs the dark mode state
        const dark = this._ifaceSettings.get_string('color-scheme') === 'prefer-dark';
        setOn(this._dark, dark);

        const bl = findBacklight();
        const blMax = bl ? readInt(`${BL_DIR}/${bl}/max_brightness`) : null;
        const blCur = bl ? readInt(`${BL_DIR}/${bl}/brightness`) : null;
        if (bl && blMax && blCur !== null) {
            glideTo(this._display.slider, Math.min(1, blCur / blMax));
        } else {
            propGet(Gio.DBus.session, 'org.gnome.SettingsDaemon.Power', '/org/gnome/SettingsDaemon/Power',
                'org.gnome.SettingsDaemon.Power.Screen', 'Brightness', b => {
                    this._building = true;
                    if (b !== null && b >= 0)
                        glideTo(this._display.slider, b / 100);
                    this._building = false;
                });
        }

        try {
            this._mixer ??= Volume.getMixerControl();
            const sink = this._mixer.get_default_sink();
            if (sink)
                glideTo(this._sound.slider, Math.min(1, sink.volume / this._mixer.get_vol_max_norm()));
        } catch (e) {
            console.warn(`macos-cc: mixer unavailable: ${e}`);
        }

        this._building = false;
        this._refreshMedia();
    }

    // Changes the play/pause glyph. With animations enabled it uses a
    // crossfade (the glyph shrinks and fades, then the new one appears with a
    // bounce). The comparison against _macGlyph avoids replaying the animation
    // on every sync (which arrives very often).
    _setPlayGlyph(name) {
        const ic = this._playBtn?.child;
        if (!ic || ic._macGlyph === name)
            return;
        const first = ic._macGlyph === undefined;   // first time: no animation
        ic._macGlyph = name;
        if (first || !_anim.enabled) {
            ic.gicon = symbol(name);
            return;
        }
        ic.ease({
            opacity: 0,   // first: it binds the onComplete for us
            scale_x: 0.7,
            scale_y: 0.7,
            duration: _anim.iconOut,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                ic.gicon = symbol(name);
                ic.ease({
                    opacity: 255,
                    scale_x: 1,
                    scale_y: 1,
                    duration: _anim.iconIn,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                });
            },
        });
    }

    _refreshMedia() {
        findPlayer(name => {
            if (!this._panel)
                return;
            if (!name) {
                this._mediaTitle.text = tr('notPlaying');
                this._mediaSub.text = '';
                this._setPlayGlyph('play');
                this._setArt(null);
                return;
            }
            const get = prop => new Promise(res => Gio.DBus.session.call(
                name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', [PLAYER_IFACE, prop]), GLib.VariantType.new('(v)'),
                NONE, -1, null, (c, r) => {
                    try {
                        res(c.call_finish(r).get_child_value(0).get_variant());
                    } catch (e) {
                        res(null);
                    }
                }));
            Promise.all([get('PlaybackStatus'), get('Metadata')]).then(([st, md]) => {
                if (!this._panel)
                    return;
                const playing = st?.get_string()[0] === 'Playing';
                this._setPlayGlyph(playing ? 'pause' : 'play');
                try {
                    const m = md.deepUnpack();
                    this._mediaTitle.text = m['xesam:title']?.deepUnpack() || tr('notPlaying');
                    const rawArtist = m['xesam:artist']?.deepUnpack?.();
                    const artist = Array.isArray(rawArtist) ? rawArtist.join(', ') : (rawArtist || '');
                    const album = m['xesam:album']?.deepUnpack?.() || '';
                    this._mediaSub.text = artist || album;
                    this._setArt(m['mpris:artUrl']?.deepUnpack() ?? null);
                } catch (e) {
                    this._mediaTitle.text = tr('notPlaying');
                    this._mediaSub.text = '';
                    this._setArt(null);
                }
            });
        });
    }
}
