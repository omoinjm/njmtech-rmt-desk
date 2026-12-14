// Package capture grabs screen contents. Screen is backed by kbinani/screenshot
// (Windows GDI, Linux X11/portal) and, on macOS, by screen_darwin.go
// (ScreenCaptureKit on 14+, CoreGraphics before); faster per-OS backends
// (DXGI duplication, PipeWire) can be added behind the same interface.
package capture

import (
	"errors"
	"image"
)

type Display struct {
	Index  int             `json:"index"`
	Bounds image.Rectangle `json:"-"`
	Width  int             `json:"width"`
	Height int             `json:"height"`
}

type Capturer interface {
	Displays() []Display
	Capture(display int) (*image.RGBA, error)
}

// CursorImage is a PNG-encoded pointer sprite with its hotspot.
type CursorImage struct {
	Serial uint32
	Width  int
	Height int
	XHot   int
	YHot   int
	PNG    []byte
}

// CursorCapturer is optionally implemented by capturers that can report the
// host pointer sprite independently of screen pixels.
type CursorCapturer interface {
	Cursor(lastSerial uint32) (*CursorImage, error)
}

var ErrNoDisplay = errors.New("capture: no such display")

// New returns the best capturer for this platform.
func New() Capturer {
	if c, err := newNative(); err == nil {
		return c
	}
	return Screen{}
}
