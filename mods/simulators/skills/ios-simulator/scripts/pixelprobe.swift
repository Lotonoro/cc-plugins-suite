// pixelprobe: region colour and WCAG contrast reader for PNG screenshots.
// Only ImageIO and CoreGraphics. Run: swift pixelprobe.swift <command> ...   or  swiftc -O pixelprobe.swift -o pixelprobe
//
//   profile  <png>
//   dominant <png> --rect x,y,w,h [--scale S] [--top N] [--min-frac F] [--space srgb|native]
//   contrast <hexA> <hexB>
//   contrast <png> --rect x,y,w,h --rect2 x,y,w,h [--scale S] [--space srgb|native]
//   ink      <png> --rect x,y,w,h [--scale S] [--min-frac F]   (text in one region: background = dominant, ink = the frequent colour furthest in contrast from it, plus their ratio)
//   regions  <png> --color RRGGBB [--tol T] [--min-area A] [--scale S] [--space srgb|native]
//
// Rectangles and printed regions are in points; --scale is pixels per point (3 on an iPhone 17 screenshot),
// and every command's default of 1 reads points as pixels. --min-area alone counts pixels.
// --space srgb (default) converts every pixel to sRGB before reading; native reads the file's own
// components with no conversion (what simctl screenshot's sRGB file and a Display P3 file each hold).
import Foundation
import ImageIO
import CoreGraphics

func fail(_ m: String) -> Never { FileHandle.standardError.write((m + "\n").data(using: .utf8)!); exit(2) }

struct Pixels { let w: Int; let h: Int; let data: [UInt8] // RGBA, 4 bytes per pixel, alpha ignored
    func rgb(_ x: Int, _ y: Int) -> (UInt8, UInt8, UInt8) { let i = (y * w + x) * 4; return (data[i], data[i+1], data[i+2]) } }

func loadImage(_ path: String) -> CGImage {
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          CGImageSourceGetCount(src) > 0,
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { fail("cannot decode PNG: \(path)") }
    return img
}

func pixels(_ img: CGImage, native: Bool) -> Pixels {
    let cs: CGColorSpace = native ? (img.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB)!) : CGColorSpace(name: CGColorSpace.sRGB)!
    // A context needs an RGB-model space; a grayscale or other native profile is read through sRGB instead.
    let space = cs.model == .rgb ? cs : CGColorSpace(name: CGColorSpace.sRGB)!
    var buf = [UInt8](repeating: 0, count: img.width * img.height * 4)
    let ok: Bool = buf.withUnsafeMutableBytes { p in
        guard let ctx = CGContext(data: p.baseAddress, width: img.width, height: img.height, bitsPerComponent: 8,
                                  bytesPerRow: img.width * 4, space: space,
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
        ctx.interpolationQuality = .none
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
        return true
    }
    if !ok { fail("cannot create bitmap context") }
    return Pixels(w: img.width, h: img.height, data: buf)
}

func hex(_ c: (UInt8, UInt8, UInt8)) -> String { String(format: "#%02X%02X%02X", c.0, c.1, c.2) }

func parseHex(_ s: String) -> (UInt8, UInt8, UInt8) {
    let t = s.hasPrefix("#") ? String(s.dropFirst()) : s
    guard t.count == 6, let v = UInt32(t, radix: 16) else { fail("bad colour \(s), want RRGGBB") }
    return (UInt8(v >> 16 & 255), UInt8(v >> 8 & 255), UInt8(v & 255))
}

func luminance(_ c: (UInt8, UInt8, UInt8)) -> Double {
    func lin(_ v: UInt8) -> Double { let s = Double(v) / 255; return s <= 0.04045 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4) }
    return 0.2126 * lin(c.0) + 0.7152 * lin(c.1) + 0.0722 * lin(c.2)
}

func ratio(_ a: (UInt8, UInt8, UInt8), _ b: (UInt8, UInt8, UInt8)) -> Double {
    let la = luminance(a), lb = luminance(b)
    return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
}

func parseRect(_ s: String, scale: Double, w: Int, h: Int) -> (x0: Int, y0: Int, x1: Int, y1: Int) {
    let p = s.split(separator: ",").compactMap { Double($0) }
    guard p.count == 4, p[2] > 0, p[3] > 0 else { fail("bad rect \(s), want x,y,w,h") }
    let x0 = Int((p[0] * scale).rounded()), y0 = Int((p[1] * scale).rounded())
    let x1 = Int(((p[0] + p[2]) * scale).rounded()), y1 = Int(((p[1] + p[3]) * scale).rounded())
    guard x0 >= 0, y0 >= 0, x1 <= w, y1 <= h, x1 > x0, y1 > y0 else { fail("rect \(s) at scale \(scale) is outside the \(w)x\(h) image") }
    return (x0, y0, x1, y1)
}

func dominant(_ px: Pixels, _ r: (x0: Int, y0: Int, x1: Int, y1: Int)) -> [(c: (UInt8, UInt8, UInt8), n: Int)] {
    var counts: [UInt32: Int] = [:]
    for y in r.y0..<r.y1 { for x in r.x0..<r.x1 { let c = px.rgb(x, y); counts[UInt32(c.0) << 16 | UInt32(c.1) << 8 | UInt32(c.2), default: 0] += 1 } }
    return counts.sorted { $0.value != $1.value ? $0.value > $1.value : $0.key < $1.key }
        .map { (c: (UInt8(($0.key >> 16) & 255), UInt8(($0.key >> 8) & 255), UInt8($0.key & 255)), n: $0.value) }
}

var args = Array(CommandLine.arguments.dropFirst())
func opt(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name) else { return nil }
    guard i + 1 < args.count else { fail("\(name) needs a value") }
    return args[i + 1]
}
// A malformed value is refused: a default in its place would print plausible numbers for the wrong rectangle or colour.
func number(_ name: String, _ fallback: Double) -> Double {
    guard let s = opt(name) else { return fallback }
    guard let v = Double(s), v.isFinite, v >= 0 else { fail("\(name) needs a number of 0 or more, got \(s)") }
    return v
}
func whole(_ name: String, _ fallback: Int) -> Int {
    guard let s = opt(name) else { return fallback }
    guard let v = Int(s), v >= 0 else { fail("\(name) needs a whole number of 0 or more, got \(s)") }
    return v
}
guard let cmd = args.first else { fail("usage: pixelprobe profile|dominant|contrast|ink|regions ... (see source header)") }
let scale = number("--scale", 1)
if scale == 0 { fail("--scale needs a number above 0") }
let space = opt("--space") ?? "srgb"
if space != "srgb" && space != "native" { fail("--space needs srgb or native, got \(space)") }
let native = space == "native"

func report(_ px: Pixels, _ r: (x0: Int, y0: Int, x1: Int, y1: Int), top: Int, minFrac: Double, label: String) -> [(c: (UInt8, UInt8, UInt8), frac: Double)] {
    let total = (r.x1 - r.x0) * (r.y1 - r.y0)
    let d = dominant(px, r)
    var out: [(c: (UInt8, UInt8, UInt8), frac: Double)] = []
    print("\(label): region px \(r.x0),\(r.y0) to \(r.x1),\(r.y1) (\(total) px), \(d.count) distinct colours")
    for e in d.prefix(top) {
        let f = Double(e.n) / Double(total)
        if f < minFrac && !out.isEmpty { break }
        print(String(format: "  %@  %6.2f%%  (%d, %d, %d)", hex(e.c), f * 100, Int(e.c.0), Int(e.c.1), Int(e.c.2)))
        out.append((e.c, f))
    }
    return out
}

switch cmd {
case "profile":
    guard args.count >= 2 else { fail("profile <png>") }
    let img = loadImage(args[1])
    let cs = img.colorSpace
    print("size \(img.width)x\(img.height) bitsPerComponent \(img.bitsPerComponent) bitsPerPixel \(img.bitsPerPixel) alpha \(img.alphaInfo.rawValue)")
    print("colour space name: \(cs?.name as String? ?? "none (untagged)")")
    print("model: \(cs.map { String(describing: $0.model) } ?? "none"); has ICC data: \(cs?.copyICCData() != nil)")
    if let d = cs?.copyICCData() as Data? { print("ICC profile bytes \(d.count)") }
case "dominant":
    guard args.count >= 2, let rs = opt("--rect") else { fail("dominant <png> --rect x,y,w,h") }
    let img = loadImage(args[1]); let px = pixels(img, native: native)
    _ = report(px, parseRect(rs, scale: scale, w: px.w, h: px.h), top: whole("--top", 3), minFrac: number("--min-frac", 0.02), label: "dominant (\(native ? "native" : "sRGB"))")
case "contrast":
    if args.count >= 3, !args[1].lowercased().hasSuffix(".png") {
        let a = parseHex(args[1]), b = parseHex(args[2])
        print(String(format: "%@ on %@: %.2f:1", hex(a), hex(b), ratio(a, b)))
        print("normal text AA (4.5): \(ratio(a, b) >= 4.5 ? "pass" : "fail"), large text / UI AA (3.0): \(ratio(a, b) >= 3 ? "pass" : "fail"), AAA (7.0): \(ratio(a, b) >= 7 ? "pass" : "fail")")
    } else {
        guard args.count >= 2, let r1 = opt("--rect"), let r2 = opt("--rect2") else { fail("contrast <png> --rect x,y,w,h --rect2 x,y,w,h  |  contrast <hexA> <hexB>") }
        let img = loadImage(args[1]); let px = pixels(img, native: native)
        let a = report(px, parseRect(r1, scale: scale, w: px.w, h: px.h), top: 3, minFrac: 0.02, label: "region 1")
        let b = report(px, parseRect(r2, scale: scale, w: px.w, h: px.h), top: 3, minFrac: 0.02, label: "region 2")
        let ca = a[0].c, cb = b[0].c
        print(String(format: "dominant %@ vs dominant %@: %.2f:1", hex(ca), hex(cb), ratio(ca, cb)))
        print("(text on a background: pass --rect over the text and the dominant colours of that one region are its background and its ink; use `contrast <hexA> <hexB>` with those two)")
    }
case "ink":
    guard args.count >= 2, let rs = opt("--rect") else { fail("ink <png> --rect x,y,w,h") }
    let img = loadImage(args[1]); let px = pixels(img, native: native)
    let r = parseRect(rs, scale: scale, w: px.w, h: px.h)
    let total = Double((r.x1 - r.x0) * (r.y1 - r.y0)); let minFrac = number("--min-frac", 0.003)
    let d = dominant(px, r); let bg = d[0].c
    var best: (c: (UInt8, UInt8, UInt8), n: Int)? = nil
    for e in d.dropFirst() where Double(e.n) / total >= minFrac { if best == nil || ratio(e.c, bg) > ratio(best!.c, bg) { best = e } }
    guard let ink = best else { print("background \(hex(bg)) only: no colour above \(minFrac * 100)% of the region"); exit(0) }
    print(String(format: "background %@ (%.1f%%), ink %@ (%.2f%%): %.2f:1", hex(bg), Double(d[0].n) / total * 100, hex(ink.c), Double(ink.n) / total * 100, ratio(ink.c, bg)))
    print("ink is the most contrasting colour with at least \(minFrac * 100)% of the region's pixels; anti-aliased edge pixels are blends, so a thin font may never reach its true ink colour")
case "regions":
    guard args.count >= 2, let cs = opt("--color") else { fail("regions <png> --color RRGGBB [--tol T] [--min-area A]") }
    let target = parseHex(cs); let tol = whole("--tol", 0); let minArea = whole("--min-area", 100)
    let img = loadImage(args[1]); let px = pixels(img, native: native)
    var mask = [Bool](repeating: false, count: px.w * px.h)
    for y in 0..<px.h { for x in 0..<px.w { let c = px.rgb(x, y)
        mask[y * px.w + x] = abs(Int(c.0) - Int(target.0)) <= tol && abs(Int(c.1) - Int(target.1)) <= tol && abs(Int(c.2) - Int(target.2)) <= tol } }
    var seen = [Bool](repeating: false, count: mask.count); var found = 0
    for start in 0..<mask.count where mask[start] && !seen[start] {
        var stack = [start]; seen[start] = true
        var minX = px.w, minY = px.h, maxX = 0, maxY = 0, area = 0
        while let i = stack.popLast() {
            let x = i % px.w, y = i / px.w; area += 1
            minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
            for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                let nx = x + dx, ny = y + dy
                if nx >= 0, ny >= 0, nx < px.w, ny < px.h, mask[ny * px.w + nx], !seen[ny * px.w + nx] { seen[ny * px.w + nx] = true; stack.append(ny * px.w + nx) }
            }
        }
        if area >= minArea {
            found += 1
            print(String(format: "region %d: points x=%.2f y=%.2f w=%.2f h=%.2f  (pixels %d,%d to %d,%d, area %d px)", found,
                         Double(minX) / scale, Double(minY) / scale, Double(maxX - minX + 1) / scale, Double(maxY - minY + 1) / scale, minX, minY, maxX + 1, maxY + 1, area))
        }
    }
    if found == 0 { print("no region of \(hex(target)) (tol \(tol)) with area >= \(minArea) px") }
default: fail("unknown command \(cmd)")
}
