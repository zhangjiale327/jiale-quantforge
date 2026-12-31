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
