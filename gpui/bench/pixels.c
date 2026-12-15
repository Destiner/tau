// Linux X11 drawable probe. Only inspect the benchmark's own visible window.
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XTest.h>
#include <X11/keysym.h>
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

int main(int argc, char **argv) {
    require(argc == 12, "Expected pid xid mode x y w h low high arg1 arg2");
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
