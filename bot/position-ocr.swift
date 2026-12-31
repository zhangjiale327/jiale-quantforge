import Foundation
import ImageIO
import Vision

// Read one bounded PNG/JPEG via stdin, without creating a screenshot file.
let input = FileHandle.standardInput.readDataToEndOfFile()
guard input.count <= 8 * 1024 * 1024,
      let source = CGImageSourceCreateWithData(input as CFData, nil),
      CGImageSourceGetCount(source) == 1,
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int,
      let height = properties[kCGImagePropertyPixelHeight] as? Int,
      width > 0, height > 0, width <= 10000, height <= 10000, width * height <= 24000000 else { exit(1) }

let options: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: 3000
]
guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { exit(1) }
if CommandLine.arguments.count > 1 {
    let rect = CommandLine.arguments.dropFirst().compactMap { Double($0) }
    guard rect.count == 4, rect.allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 1 }),
          rect[2] * rect[3] < 0.61 else { exit(1) }
    let box = CGRect(x: rect[0] * Double(image.width), y: rect[1] * Double(image.height),
                     width: rect[2] * Double(image.width), height: rect[3] * Double(image.height))
    let output = NSMutableData()
    guard let card = image.cropping(to: box.integral), card.width >= 200, card.height >= 65,
          let destination = CGImageDestinationCreateWithData(output, "public.png" as CFString, 1, nil) else { exit(1) }
    var prepared = card
    if card.width < 750, let context = CGContext(data: nil, width: card.width * 2, height: card.height * 2,
                                               bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                               bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) {
        context.interpolationQuality = .high
        context.draw(card, in: CGRect(x: 0, y: 0, width: context.width, height: context.height))
        prepared = context.makeImage() ?? card
    }
    CGImageDestinationAddImage(destination, prepared, nil)
    guard CGImageDestinationFinalize(destination) else { exit(1) }
    FileHandle.standardOutput.write(output as Data)
    exit(0)
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = false
do {
    try VNImageRequestHandler(cgImage: image).perform([request])
    let lines = (request.results ?? []).prefix(200).compactMap { item -> [String: Any]? in
        guard let best = item.topCandidates(1).first else { return nil }
        let rect = item.boundingBox
        return ["text": String(best.string.prefix(180)), "x": rect.minX, "y": 1 - rect.midY, "w": rect.width, "h": rect.height]
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: lines))
} catch { exit(1) }
