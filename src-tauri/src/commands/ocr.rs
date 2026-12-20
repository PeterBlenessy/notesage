//! Text recognition: the words in a picture of a page.
//!
//! Knowledge reads PDFs in the app window, where pdf.js gives it the text
//! layer. A scan has none — it is pictures of pages — so the window draws
//! each page and hands the picture here, and Apple's Vision framework reads
//! it. On this Mac: nothing is sent anywhere, and no model is downloaded
//! (Vision's text recogniser ships with macOS).
//!
//! macOS only. Elsewhere [`ocr_available`] answers `false` and the caller
//! sets a scan aside as before.

use base64::Engine;

/// An encoded image larger than this is refused. A page drawn at the size
/// the window uses is a few hundred kilobytes; this is a bound, not a target.
pub(crate) const MAX_IMAGE_BYTES: usize = 24 * 1024 * 1024;

/// Lines of recognised text as one text: one line each, trimmed, blank ones
/// left out.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) fn join_lines(lines: impl IntoIterator<Item = String>) -> String {
    let mut text = String::new();
    for line in lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(line);
    }
    text
}

/// Decode the image a caller sent, holding it to [`MAX_IMAGE_BYTES`].
pub(crate) fn decode_image(image_base64: &str) -> Result<Vec<u8>, String> {
    // Four characters carry three bytes: refuse before decoding.
    if image_base64.len() / 4 * 3 > MAX_IMAGE_BYTES + 3 {
        return Err("The image is too large for text recognition".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(image_base64.trim())
        .map_err(|e| format!("The image is not valid base64: {}", e))?;
    if bytes.is_empty() {
        return Err("The image is empty".to_string());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("The image is too large for text recognition".to_string());
    }
    Ok(bytes)
}

#[cfg(target_os = "macos")]
mod vision {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::AnyThread;
    use objc2_foundation::{NSArray, NSData, NSDictionary};
    use objc2_vision::{
        VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel,
    };

    /// The lines of text Vision finds in an encoded image (PNG, JPEG, …), in
    /// the order Vision reports them: top to bottom.
    pub(crate) fn recognize_lines(image: &[u8]) -> Result<Vec<String>, String> {
        autoreleasepool(|_| {
            let data = NSData::with_bytes(image);
            let options = NSDictionary::new();
            let handler = VNImageRequestHandler::initWithData_options(
                VNImageRequestHandler::alloc(),
                &data,
                &options,
            );
            let request = VNRecognizeTextRequest::new();
            request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
            request.setUsesLanguageCorrection(true);
            // The language is the document's, not the user's: a Swedish
            // reader saves English papers. Vision works it out per image.
            request.setAutomaticallyDetectsLanguage(true);
            let as_request: Retained<VNRequest> =
                Retained::into_super(Retained::into_super(request.clone()));
            let requests = NSArray::from_retained_slice(&[as_request]);
            handler
                .performRequests_error(&requests)
                .map_err(|error| format!("Text recognition failed: {}", error.localizedDescription()))?;
            let mut lines = Vec::new();
            if let Some(observations) = request.results() {
                for observation in observations.iter() {
                    // The best reading of each line; Vision ranks them itself.
                    if let Some(best) = observation.topCandidates(1).firstObject() {
                        lines.push(best.string().to_string());
                    }
                }
            }
            Ok(lines)
        })
    }
}

/// The text in an encoded image, or an error on a system that cannot read one.
pub(crate) fn recognize_text(image: &[u8]) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        vision::recognize_lines(image).map(join_lines)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = image;
        Err("Text recognition is only available on macOS".to_string())
    }
}

/// Whether this build can recognise text in an image at all.
#[tauri::command]
pub fn ocr_available() -> bool {
    cfg!(target_os = "macos")
}

/// The text in one image (a page of a scanned document), as lines top to
/// bottom. `image_base64` is the encoded image file — PNG or JPEG — not raw
/// pixels. Empty when the picture has no text in it.
///
/// Runs on a blocking thread: recognising a page takes around a second.
#[tauri::command]
pub async fn ocr_recognize_image(image_base64: String) -> Result<String, String> {
    let image = decode_image(&image_base64)?;
    drop(image_base64);
    tokio::task::spawn_blocking(move || recognize_text(&image))
        .await
        .map_err(|e| format!("Text recognition did not finish: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognised_lines_become_one_text_without_blank_lines() {
        let lines = vec!["  The policy rate ".to_string(), String::new(), "   ".to_string(), "was 2.25 percent.".to_string()];
        assert_eq!(join_lines(lines), "The policy rate\nwas 2.25 percent.");
        assert_eq!(join_lines(Vec::<String>::new()), "");
    }

    #[test]
    fn an_image_is_decoded_and_held_to_the_size_limit() {
        let encoded = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG");
        assert_eq!(decode_image(&encoded).unwrap(), b"\x89PNG");
        assert!(decode_image("").is_err());
        assert!(decode_image("not base64 at all!").is_err());
        // Refused by its length alone, before any of it is decoded.
        let huge = "A".repeat((MAX_IMAGE_BYTES / 3 + 2) * 4);
        assert_eq!(decode_image(&huge).unwrap_err(), "The image is too large for text recognition");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn says_so_where_there_is_no_text_recognition() {
        assert!(!ocr_available());
        assert!(recognize_text(b"anything").unwrap_err().contains("only available on macOS"));
    }

    /// The real thing, on the real framework: a picture of three printed
    /// sentences is read back as those sentences. Runs where Vision exists
    /// (the macOS job in CI, and a developer's Mac).
    #[cfg(target_os = "macos")]
    #[test]
    fn reads_the_text_in_a_picture_of_a_page() {
        assert!(ocr_available());
        let image = include_bytes!("../../tests/fixtures/ocr-sample.png");
        let text = recognize_text(image).expect("Vision reads the fixture");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3, "three lines of text, got: {text:?}");
        // Top to bottom, in reading order.
        assert!(lines[0].contains("policy rate") && lines[0].contains("2.25"), "{text:?}");
        assert!(lines[1].contains("Solar panels") && lines[1].contains("ten years"), "{text:?}");
        assert!(lines[2].contains("Notesage") && lines[2].contains("scanned pages"), "{text:?}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_picture_that_is_not_one_is_an_error_not_a_crash() {
        assert!(recognize_text(b"this is not an image").is_err());
    }
}
