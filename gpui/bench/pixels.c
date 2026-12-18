// Linux X11 drawable probe. Only inspect the benchmark's own visible window.
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XTest.h>
#include <X11/keysym.h>
#include <errno.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static Display *display;
static Window window;
static int x, y, width, height;

static double now(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

static void require(bool test, const char *reason) {
    if (!test) {
        fprintf(stderr, "%s\n", reason);
        exit(1);
    }
}

static void verify(unsigned long pid) {
    Atom type;
    int format;
    unsigned long n, rest;
    unsigned char *value = NULL;
    XWindowAttributes attr;
    require(XGetWindowAttributes(display, window, &attr) && attr.map_state == IsViewable,
            "Window is not visible");
    require(XGetWindowProperty(display, window, XInternAtom(display, "_NET_WM_PID", False),
                               0, 1, False, XA_CARDINAL, &type, &format, &n, &rest, &value) == Success &&
                type == XA_CARDINAL && format == 32 && n == 1 && *(unsigned long *)value == pid,
            "Unexpected window owner");
    XFree(value);
    Window focus;
    int revert;
    XGetInputFocus(display, &focus, &revert);
    // GTK may hand focus to its own embedded WebKit child on a click.
    while (focus != window) {
        Window root, parent, *children;
        unsigned count;
        require(focus != None && focus != PointerRoot &&
                    XQueryTree(display, focus, &root, &parent, &children, &count) &&
                    parent != None, "Benchmark window lost focus");
        if (children) XFree(children);
        focus = parent;
    }
}

// Count dark text, excluding the light placeholder, orange insertion caret and canvas.
// A full wheel step can replace a row with one of nearly identical ink density.
// Compare its glyph mask rather than the number of pixels when scrolling.
static unsigned char original[200 * 24];
static uint32_t mask;
static int ink(bool remember, bool compare) {
    if (remember || compare)
        require(width * height <= (int)sizeof(original), "Scroll sample too large");
    XImage *image = XGetImage(display, window, x, y, width, height, AllPlanes, ZPixmap);
    require(image && image->red_mask == 0xff0000 && image->green_mask == 0xff00 &&
                image->blue_mask == 0xff, "Unsupported X11 pixel format");
    mask = 2166136261u;
    int total = 0;
    for (int row = 0; row < height; row++) {
        for (int col = 0; col < width; col++) {
            unsigned long rgb = XGetPixel(image, col, row);
            bool dark = ((rgb >> 16) & 255) < 160 && ((rgb >> 8) & 255) < 160 && (rgb & 255) < 200;
            mask = (mask ^ dark) * 16777619u;
            int i = row * width + col;
            if (remember) original[i] = dark;
            total += compare ? (dark != original[i]) : dark;
        }
    }
    XDestroyImage(image);
    return total;
}

static void click(int px, int py, int button) {
    Window root, child;
    int rx, ry, wx, wy;
    unsigned int state;
    XWarpPointer(display, None, window, 0, 0, 0, 0, px, py);
    require(XQueryPointer(display, window, &root, &child, &rx, &ry, &wx, &wy, &state) &&
                wx == px && wy == py && !state,
            "Pointer or modifier interference");
    XTestFakeButtonEvent(display, button, True, 0);
    XTestFakeButtonEvent(display, button, False, 0);
}

static long sustain_number(const char *value, long maximum) {
    char *end;
    errno = 0;
    long parsed = strtol(value, &end, 10);
    require(*value && !*end && !errno && parsed >= 0 && parsed <= maximum,
            "Invalid sustain argument");
    return parsed;
}

static int sustain_error(Display *connection, XErrorEvent *event) {
    (void)connection;
    (void)event;
    require(false, "Sustain X11 operation failed");
    return 0;
}

static int sustain_disconnect(Display *connection) {
    (void)connection;
    require(false, "Sustain X11 connection failed");
    return 0;
}

static void sustain_geometry(unsigned long pid, int a, int b) {
    verify(pid);
    XWindowAttributes attr, screen;
    Window child;
    int rx, ry;
    require(XGetWindowAttributes(display, window, &attr) && attr.class == InputOutput &&
                x >= 0 && y >= 0 && width > 0 && height > 0 &&
                x <= attr.width && width <= attr.width - x &&
                y <= attr.height && height <= attr.height - y &&
                a >= 0 && a < attr.width && b >= 0 && b < attr.height &&
                XGetWindowAttributes(display, attr.root, &screen) &&
                XTranslateCoordinates(display, window, attr.root, 0, 0, &rx, &ry, &child) &&
                rx >= 0 && ry >= 0 && attr.width <= screen.width - rx &&
                attr.height <= screen.height - ry,
            "Invalid sustain viewport");
}

static double sustain_click(unsigned long pid, int a, int b) {
    // Keep other clients from changing focus or covering the target during dispatch.
    XGrabServer(display);
    verify(pid);
    XWarpPointer(display, None, window, 0, 0, 0, 0, a, b);
    Window target = DefaultRootWindow(display);
    while (target != window) {
        Window root, child;
        int rx, ry, wx, wy;
        unsigned int state;
        require(XQueryPointer(display, target, &root, &child, &rx, &ry, &wx, &wy, &state) &&
                    child != None, "Sustain target is obscured");
        target = child;
    }
    double before = now();
    click(a, b, 4);
    XUngrabServer(display);
    XSync(display, False);
    return before;
}

static bool sustain_sample(uint32_t *previous, bool baseline) {
    XImage *image = XGetImage(display, window, x, y, width, height, AllPlanes, ZPixmap);
    require(image && image->red_mask == 0xff0000 && image->green_mask == 0xff00 &&
                image->blue_mask == 0xff, "Unsupported sustain pixel format");
    bool changed = false;
    for (int row = 0; row < height; row++) {
        for (int col = 0; col < width; col++) {
            int i = row * width + col;
            uint32_t pixel = XGetPixel(image, col, row) & 0xffffff;
            if (!baseline && pixel != previous[i]) changed = true;
            previous[i] = pixel;
        }
    }
    XDestroyImage(image);
    return changed;
}

static int sustain_compare(const void *a, const void *b) {
    double left = *(const double *)a, right = *(const double *)b;
    return (left > right) - (left < right);
}

static void sustain_quantiles(double *values, int count) {
    if (!count) {
        printf("null");
        return;
    }
    qsort(values, count, sizeof(*values), sustain_compare);
    printf("{\"min\":%.3f,\"p50\":%.3f,\"p95\":%.3f,\"max\":%.3f}",
           values[0], values[(count * 50 + 99) / 100 - 1],
           values[(count * 95 + 99) / 100 - 1], values[count - 1]);
}

static void sustain(unsigned long pid, int a, int b) {
    enum { count = 160, capacity = 4096 };
    int event, error, major, minor;
    require(XTestQueryExtension(display, &event, &error, &major, &minor),
            "Sustain requires XTest");
    require(width > 0 && height > 0 && width <= 4096 && height <= 4096 &&
                (long)width * height <= 1048576, "Invalid sustain sample size");
    sustain_geometry(pid, a, b);
    uint32_t *pixels = malloc((size_t)width * height * sizeof(*pixels));
    uint32_t *initial = malloc((size_t)width * height * sizeof(*initial));
    require(pixels && initial, "Sustain allocation failed");
    XWarpPointer(display, None, window, 0, 0, 0, 0, a, b);
    XSync(display, False);
    sustain_sample(pixels, true);
    memcpy(initial, pixels, (size_t)width * height * sizeof(*pixels));
    int samples = 0;
    double max_capture_ms = 0;
    double start = now(), previous = start, next_sample = start + 7;
    double first_dispatch = 0, last_dispatch = 0, observation_gap = 0, dispatch_gap = 0;
    double changes[capacity], intervals[count], gaps[capacity];
    double max_injection_ms = 0;
    int slot = 0, sent = 0, changed = 0;
    for (;;) {
        double current = now();
        if (slot < count && current >= start + slot * 50) {
            sustain_geometry(pid, a, b);
            current = now();
            // Advance the absolute schedule after stalls; never replay overdue clicks.
            int due = current - start >= count * 50 ? count : (int)((current - start) / 50);
            if (due > slot) slot = due;
            if (slot < count) {
                // A late dispatch must not become a short catch-up pair.
                if (!sent || current - last_dispatch >= 45) {
                    double dispatched = sustain_click(pid, a, b);
                    double injection_ms = now() - dispatched;
                    if (injection_ms > max_injection_ms) max_injection_ms = injection_ms;
                    if (sent) {
                        double gap = dispatched - last_dispatch;
                        intervals[sent - 1] = gap;
                        if (gap > dispatch_gap) dispatch_gap = gap;
                    } else first_dispatch = dispatched;
                    last_dispatch = dispatched;
                    sent++;
                }
                slot++;
            }
        }
        current = now();
        if (current >= next_sample) {
            bool moved = sustain_sample(pixels, false);
            double seen = now();
            samples++;
            if (seen - current > max_capture_ms) max_capture_ms = seen - current;
            if (seen - previous > observation_gap) observation_gap = seen - previous;
            if (moved) {
                require(changed < capacity, "Sustain observation limit exceeded");
                changes[changed++] = seen;
            }
            previous = seen;
            next_sample = seen + 7;
        }
        current = now();
        if (slot == count && current >= (sent ? last_dispatch : start) + 250) break;
        double wake = next_sample;
        if (slot < count && start + slot * 50 < wake) wake = start + slot * 50;
        double wait = wake - now();
        if (wait > 0) usleep((unsigned int)(wait * 1000));
    }
    // Include the final tail sample and the dispatch interval's unchanged edges.
    double final_capture = now();
    bool moved = sustain_sample(pixels, false);
    double end = now();
    samples++;
    if (end - final_capture > max_capture_ms) max_capture_ms = end - final_capture;
    int different = 0;
    for (int i = 0; i < width * height; i++) different += pixels[i] != initial[i];
    free(initial);
    if (end - previous > observation_gap) observation_gap = end - previous;
    if (moved) {
        require(changed < capacity, "Sustain observation limit exceeded");
        changes[changed++] = end;
    }
    double edge = first_dispatch, silence = 0;
    for (int i = 0; i < changed; i++) {
        if (i) gaps[i - 1] = changes[i] - changes[i - 1];
        if (sent && changes[i] >= first_dispatch && changes[i] <= last_dispatch) {
            if (changes[i] - edge > silence) silence = changes[i] - edge;
            edge = changes[i];
        }
    }
    if (sent && last_dispatch - edge > silence) silence = last_dispatch - edge;
    printf("{\"countRequested\":%d,\"countSent\":%d,\"missed\":%d,\"elapsedMs\":%.3f,"
           "\"changedSamples\":%d,\"maxObservationGapMs\":%.3f,\"maxDispatchGapMs\":%.3f,"
           "\"maxNoChangeDuringDispatchMs\":%.3f,\"firstChangeMs\":",
           count, sent, count - sent, end - start, changed, observation_gap, dispatch_gap, silence);
    if (changed) printf("%.3f", changes[0] - start); else printf("null");
    printf(",\"lastChangeMs\":");
    if (changed) printf("%.3f", changes[changed - 1] - start); else printf("null");
    printf(",\"maxInjectionMs\":%.3f,\"samples\":%d,\"maxCaptureMs\":%.3f,"
           "\"changedPixels\":%d,\"tailUnchangedMs\":%.3f", max_injection_ms, samples,
           max_capture_ms, different, end - (changed ? changes[changed - 1] : start));
    printf(",\"dispatchIntervalsMs\":");
    sustain_quantiles(intervals, sent > 0 ? sent - 1 : 0);
    printf(",\"changeGapsMs\":");
    sustain_quantiles(gaps, changed > 0 ? changed - 1 : 0);
    printf("}\n");
    free(pixels);
}

int main(int argc, char **argv) {
    require(argc == 12, "Expected pid xid mode x y w h low high arg1 arg2");
    bool sustained = !strcmp(argv[3], "sustain");
    if (sustained) {
        require(getenv("TAU_BENCH_SUSTAIN") && !strcmp(getenv("TAU_BENCH_SUSTAIN"), "1") &&
                    getenv("TAU_BENCH_X11") && !strcmp(getenv("TAU_BENCH_X11"), "1"),
                "Sustain requires explicit X11 opt-in");
        require(sustain_number(argv[1], LONG_MAX) > 0 &&
                    sustain_number(argv[2], LONG_MAX) > 0, "Invalid sustain target");
        for (int i = 4; i < argc; i++) sustain_number(argv[i], INT_MAX);
        XSetErrorHandler(sustain_error);
        XSetIOErrorHandler(sustain_disconnect);
    }
    display = XOpenDisplay(NULL);
    require(display != NULL, "Missing X11 display");
    window = strtoul(argv[2], NULL, 10);
    unsigned long pid = strtoul(argv[1], NULL, 10);
    verify(pid);
    const char *mode = argv[3];
    if (!strcmp(mode, "close")) {
        XEvent event = {0};
        event.xclient.type = ClientMessage;
        event.xclient.window = window;
        event.xclient.message_type = XInternAtom(display, "WM_PROTOCOLS", False);
        event.xclient.format = 32;
        event.xclient.data.l[0] = XInternAtom(display, "WM_DELETE_WINDOW", False);
        event.xclient.data.l[1] = CurrentTime;
        XSendEvent(display, window, False, NoEventMask, &event);
        XCloseDisplay(display);
        return 0;
    }
    x = atoi(argv[4]); y = atoi(argv[5]); width = atoi(argv[6]); height = atoi(argv[7]);
    int low = atoi(argv[8]), high = atoi(argv[9]);
    int a = atoi(argv[10]), b = atoi(argv[11]);
    if (sustained) {
        sustain(pid, a, b);
        XCloseDisplay(display);
        return 0;
    }
    bool type = !strcmp(mode, "type"), wheel = !strcmp(mode, "wheel");
    bool watch = !strcmp(mode, "watch"), tap = !strcmp(mode, "tap");
    bool resize = !strcmp(mode, "resize"), send = !strcmp(mode, "send");
    require(watch || tap || type || wheel || resize || send, "Unknown action");
    int repeats = type ? a : 1;
    for (int i = 0; i < repeats; i++) {
        verify(pid);
        int before = ink(wheel, false);
        if (!watch && !type && !wheel)
            require(before < low || before > high, "Target already visible");
        double start = now(), previous = start, longest = 0;
        if (tap || wheel) click(a, b, wheel ? 4 : 1);
        if (resize) XResizeWindow(display, window, a, b);
        if (type || send) {
            KeyCode key = XKeysymToKeycode(display, type ? XK_m : XK_Return);
            XTestFakeKeyEvent(display, key, True, 0);
            XTestFakeKeyEvent(display, key, False, 0);
        }
        XFlush(display);
        for (;;) {
            int pixels = ink(false, wheel);
            double seen = now();
            int score = type ? pixels - before : pixels;
            if (seen - previous > longest) longest = seen - previous;
            if (score >= low && score <= high) {
                printf("%.3f %.3f %.3f %u\n", seen - start, seen - previous, longest, mask);
                break;
            }
            if (seen - start > 20000) {
                fprintf(stderr, "Target timed out: before=%d after=%d\n", before, pixels);
                return 1;
            }
            previous = seen;
            usleep(2000);
        }
        double remaining = start + b - now();
        if (i + 1 < repeats && remaining > 0) usleep((unsigned int)(remaining * 1000));
    }
    XCloseDisplay(display);
    return 0;
}
