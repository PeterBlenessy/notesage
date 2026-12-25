use crate::export::html_styles::{html_css, wrap_html_document};
use crate::export::markdown_to_docx::{markdown_to_docx, DocxOptions};
use crate::export::markdown_to_html::markdown_to_html;
use crate::export::markdown_to_pptx::markdown_to_pptx;
use crate::export::markdown_to_typst::markdown_to_typst_with_images;
use crate::export::page_settings::DocumentPageSettings;
use crate::export::templates::{generate_typst_styles, PageSize, Template, TemplateOptions};
use crate::export::typography::TypographyPresets;
use crate::export::typst_world::NotesageWorld;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Convert markdown to PDF bytes using the Typst engine.
///
/// `document_path` is the Markdown file being exported. Images are looked up
/// relative to its folder first and `project_root` second, and only files
/// inside one of those two folders are read (see [`PdfImageLoader`]).
#[tauri::command]
pub async fn export_pdf(
    markdown: String,
    title: String,
    template: String,
    include_toc: bool,
    include_page_numbers: bool,
    page_size: String,
    project_root: Option<String>,
    typography: Option<TypographyPresets>,
    page_settings: Option<DocumentPageSettings>,
    embedded_svgs: Option<Vec<String>>,
    document_path: Option<String>,
) -> Result<Vec<u8>, String> {
    let page_size = PageSize::from_str(&page_size)?;

    // Typst only sees the files registered in this in-memory world. The main
    // source is set once the document's images have been loaded into it.
    let world = NotesageWorld::new(String::new());
    let mut images = PdfImageLoader::new(&world, project_root.as_deref(), document_path.as_deref());

    // Convert markdown to Typst markup
    let typst_content = markdown_to_typst_with_images(
        &markdown,
        embedded_svgs.as_deref(),
        &mut |url| images.resolve(url),
    );

    // Generate source: use typography presets if provided, else fall back to template
    let presets = typography.unwrap_or_default();
    let template_options = TemplateOptions {
        template: Template::from_str(&template).unwrap_or(Template::Clean),
        title,
        include_toc,
        include_page_numbers,
        page_size,
    };
    let mut source = generate_typst_styles(
        &typst_content,
        &presets,
        &template_options,
    );

    // Inject custom header/footer if page settings are provided
    if let Some(ref settings) = page_settings {
        use crate::export::templates::generate_typst_header_footer;
        let hf_source = generate_typst_header_footer(settings, &template_options.title);
        // Insert header/footer rules after the page setup line
        source = inject_typst_header_footer(&source, &hf_source);
    }

    // Compile to PDF
    world.set_main_source(source);

    // Register embedded SVGs (from inline charts/drawings) as virtual files.
    // Pre-process with usvg to convert <text> elements to <path> — Typst's
    // built-in usvg doesn't have access to fonts for text rendering.
    if let Some(ref svgs) = embedded_svgs {
        for (i, svg) in svgs.iter().enumerate() {
            if !svg.is_empty() {
                let processed = preprocess_svg_text(svg);
                world.add_file(
                    &format!("/embedded-{}.svg", i),
                    processed,
                );
            }
        }
    }

    world.export_pdf()
}

/// Convert markdown to PPTX bytes.
#[tauri::command]
pub async fn export_pptx(
    markdown: String,
    title: String,
    template: String,
    project_root: Option<String>,
    embedded_svgs: Option<Vec<String>>,
) -> Result<Vec<u8>, String> {
    markdown_to_pptx(
        &markdown,
        &title,
        &template,
        project_root.as_deref(),
        embedded_svgs.as_deref(),
    )
}

/// Convert markdown to DOCX bytes.
#[tauri::command]
pub async fn export_docx(
    markdown: String,
    title: String,
    template: String,
    include_toc: bool,
    include_page_numbers: bool,
    page_size: String,
    project_root: Option<String>,
    typography: Option<TypographyPresets>,
    page_settings: Option<DocumentPageSettings>,
    embedded_svgs: Option<Vec<String>>,
) -> Result<Vec<u8>, String> {
    let options = DocxOptions {
        include_toc,
        include_page_numbers,
        page_size,
        project_root,
    };
    markdown_to_docx(&markdown, &title, &template, &options, typography.as_ref(), page_settings.as_ref(), embedded_svgs.as_deref())
}

/// Render markdown to a complete HTML document or body fragment.
#[tauri::command]
pub async fn render_html(
    markdown: String,
    title: String,
    theme: String,
    include_styles: bool,
    project_root: Option<String>,
    typography: Option<TypographyPresets>,
    page_settings: Option<DocumentPageSettings>,
    embedded_svgs: Option<Vec<String>>,
) -> Result<String, String> {
    let body = markdown_to_html(&markdown, &theme, project_root.as_deref(), embedded_svgs.as_deref());

    if include_styles {
        let base_css = html_css(&theme);
        // Generate typography override CSS if presets are provided
        let presets = typography.unwrap_or_default();
        let typography_css = generate_html_typography_css(&presets);
        // Generate header/footer CSS if page settings are provided
        let hf_css = page_settings.as_ref()
            .map(|ps| generate_html_header_footer_css(ps, &title))
            .unwrap_or_default();
        let css = format!("{}\n{}\n{}", base_css, typography_css, hf_css);

        // Generate visible header/footer HTML elements for screen viewing
        let hf_html = page_settings.as_ref()
            .map(|ps| generate_html_header_footer_elements(ps, &title))
            .unwrap_or_default();

        Ok(wrap_html_document(&body, &title, &theme, &css, &hf_html))
    } else {
        // Clipboard mode: return body fragment only
        Ok(body)
    }
}

/// Insert Typst header/footer rules into the source after the page setup line.
fn inject_typst_header_footer(source: &str, hf_source: &str) -> String {
    // Find the first #set page(...) line and insert after it
    if let Some(pos) = source.find("#set page(paper:") {
        if let Some(newline) = source[pos..].find('\n') {
            let insert_pos = pos + newline + 1;
            let mut result = String::with_capacity(source.len() + hf_source.len());
            result.push_str(&source[..insert_pos]);
            result.push_str(hf_source);
            result.push('\n');
            result.push_str(&source[insert_pos..]);
            return result;
        }
    }
    // Fallback: prepend
    format!("{}\n{}", hf_source, source)
}

/// Generate CSS for `@page` rules and visible header/footer from page settings.
fn generate_html_header_footer_css(
    settings: &DocumentPageSettings,
    title: &str,
) -> String {
    use crate::export::page_settings::{has_content, resolve_variables, VariableContext};

    let today = chrono::Local::now().format("%B %d, %Y").to_string();
    let ctx = VariableContext {
        page: "counter(page)",
        pages: "counter(pages)",
        title,
        date: &today,
    };

    let mut css = String::new();

    // @page rules for print (CSS Paged Media)
    css.push_str("\n/* Page header/footer for print */\n");

    if has_content(&settings.header) || has_content(&settings.footer) {
        css.push_str("@page {\n");
        // Header columns
        if !settings.header.left.is_empty() {
            let val = resolve_variables(&settings.header.left, &ctx);
            css.push_str(&format!("  @top-left {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&val)));
        }
        if !settings.header.center.is_empty() {
            let val = resolve_variables(&settings.header.center, &ctx);
            css.push_str(&format!("  @top-center {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&val)));
        }
        if !settings.header.right.is_empty() {
            let val = resolve_variables(&settings.header.right, &ctx);
            css.push_str(&format!("  @top-right {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&val)));
        }
        // Footer columns
        if !settings.footer.left.is_empty() {
            let val = resolve_variables(&settings.footer.left, &ctx);
            css.push_str(&format!("  @bottom-left {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&val)));
        }
        if !settings.footer.center.is_empty() {
            let val = resolve_variables(&settings.footer.center, &ctx);
            css.push_str(&format!("  @bottom-center {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&val)));
        }
        if !settings.footer.right.is_empty() {
            let val = resolve_variables(&settings.footer.right, &ctx);
            css.push_str(&format!("  @bottom-right {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&val)));
        }
        css.push_str("}\n");
    }

    // @page :first rules for different first page
    if settings.header.different_first_page || settings.footer.different_first_page {
        css.push_str("@page :first {\n");
        if settings.header.different_first_page {
            if let Some(ref fp) = settings.header.first_page {
                let fp_ctx = VariableContext {
                    page: "counter(page)",
                    pages: "counter(pages)",
                    title,
                    date: &today,
                };
                if fp.left.is_empty() && fp.center.is_empty() && fp.right.is_empty() {
                    // Empty first page header
                    css.push_str("  @top-left { content: none; }\n");
                    css.push_str("  @top-center { content: none; }\n");
                    css.push_str("  @top-right { content: none; }\n");
                } else {
                    if !fp.left.is_empty() {
                        css.push_str(&format!("  @top-left {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&resolve_variables(&fp.left, &fp_ctx))));
                    } else {
                        css.push_str("  @top-left { content: none; }\n");
                    }
                    if !fp.center.is_empty() {
                        css.push_str(&format!("  @top-center {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&resolve_variables(&fp.center, &fp_ctx))));
                    } else {
                        css.push_str("  @top-center { content: none; }\n");
                    }
                    if !fp.right.is_empty() {
                        css.push_str(&format!("  @top-right {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&resolve_variables(&fp.right, &fp_ctx))));
                    } else {
                        css.push_str("  @top-right { content: none; }\n");
                    }
                }
            } else {
                // No first page config means suppress header on first page
                css.push_str("  @top-left { content: none; }\n");
                css.push_str("  @top-center { content: none; }\n");
                css.push_str("  @top-right { content: none; }\n");
            }
        }
        if settings.footer.different_first_page {
            if let Some(ref fp) = settings.footer.first_page {
                let fp_ctx = VariableContext {
                    page: "counter(page)",
                    pages: "counter(pages)",
                    title,
                    date: &today,
                };
                if fp.left.is_empty() && fp.center.is_empty() && fp.right.is_empty() {
                    css.push_str("  @bottom-left { content: none; }\n");
                    css.push_str("  @bottom-center { content: none; }\n");
                    css.push_str("  @bottom-right { content: none; }\n");
                } else {
                    if !fp.left.is_empty() {
                        css.push_str(&format!("  @bottom-left {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&resolve_variables(&fp.left, &fp_ctx))));
                    } else {
                        css.push_str("  @bottom-left { content: none; }\n");
                    }
                    if !fp.center.is_empty() {
                        css.push_str(&format!("  @bottom-center {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&resolve_variables(&fp.center, &fp_ctx))));
                    } else {
                        css.push_str("  @bottom-center { content: none; }\n");
                    }
                    if !fp.right.is_empty() {
                        css.push_str(&format!("  @bottom-right {{ content: \"{}\"; font-size: 9pt; color: #888; }}\n", css_escape(&resolve_variables(&fp.right, &fp_ctx))));
                    } else {
                        css.push_str("  @bottom-right { content: none; }\n");
                    }
                }
            } else {
                css.push_str("  @bottom-left { content: none; }\n");
                css.push_str("  @bottom-center { content: none; }\n");
                css.push_str("  @bottom-right { content: none; }\n");
            }
        }
        css.push_str("}\n");
    }

    // Visible header/footer styles for screen viewing
    css.push_str(r#"
/* Visible header/footer for screen */
.notesage-page-header, .notesage-page-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  max-width: 720px;
  margin: 0 auto;
  padding: 8px 24px;
  font-size: 0.75em;
  color: var(--muted-fg, #888);
}
.notesage-page-header {
  border-bottom: 1px solid var(--border, #e5e5e5);
  margin-bottom: 0;
}
.notesage-page-footer {
  border-top: 1px solid var(--border, #e5e5e5);
  margin-top: 0;
}
.notesage-page-header span, .notesage-page-footer span {
  flex: 1;
}
.notesage-page-header span:nth-child(2), .notesage-page-footer span:nth-child(2) {
  text-align: center;
}
.notesage-page-header span:nth-child(3), .notesage-page-footer span:nth-child(3) {
  text-align: right;
}
@media print {
  .notesage-page-header, .notesage-page-footer { display: none; }
}
"#);

    css
}

/// Generate visible HTML header/footer elements for screen viewing.
fn generate_html_header_footer_elements(
    settings: &DocumentPageSettings,
    title: &str,
) -> String {
    use crate::export::page_settings::{has_content, resolve_variables, VariableContext};

    let today = chrono::Local::now().format("%B %d, %Y").to_string();
    let ctx = VariableContext {
        page: "",
        pages: "",
        title,
        date: &today,
    };

    let mut html = String::new();

    if has_content(&settings.header) {
        let left = html_escape_content(&resolve_variables(&settings.header.left, &ctx));
        let center = html_escape_content(&resolve_variables(&settings.header.center, &ctx));
        let right = html_escape_content(&resolve_variables(&settings.header.right, &ctx));
        html.push_str(&format!(
            "<div class=\"notesage-page-header\"><span>{}</span><span>{}</span><span>{}</span></div>\n",
            left, center, right
        ));
    }

    // The body content goes between header and footer (handled by wrap_html_document)
    // Footer marker — will be placed after body
    if has_content(&settings.footer) {
        let left = html_escape_content(&resolve_variables(&settings.footer.left, &ctx));
        let center = html_escape_content(&resolve_variables(&settings.footer.center, &ctx));
        let right = html_escape_content(&resolve_variables(&settings.footer.right, &ctx));
        html.push_str(&format!(
            "<div class=\"notesage-page-footer\"><span>{}</span><span>{}</span><span>{}</span></div>\n",
            left, center, right
        ));
    }

    html
}

/// Escape special characters for CSS string values.
fn css_escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\A ")
}

/// Escape HTML special characters in content text.
fn html_escape_content(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Generate CSS overrides from typography presets for HTML export.
fn generate_html_typography_css(presets: &TypographyPresets) -> String {
    use crate::export::typography::{resolve_font_family, ExportFormat};

    let p = &presets.paragraph;
    let body_font = resolve_font_family(&p.font_family, ExportFormat::Html);
    let code_font = resolve_font_family(&presets.code_font_family, ExportFormat::Html);

    let mut css = String::new();
    css.push_str(&format!(
        "body {{ font-family: \"{}\", system-ui, sans-serif; font-size: {}px; line-height: {}; }}\n",
        body_font, p.font_size, p.line_height
    ));
    css.push_str(&format!(
        "p {{ margin-bottom: {}em; }}\n",
        p.paragraph_spacing
    ));

    for level in 1..=6u8 {
        let h = presets.heading(level);
        let font = resolve_font_family(&h.font_family, ExportFormat::Html);
        css.push_str(&format!(
            "h{} {{ font-family: \"{}\", system-ui, sans-serif; font-size: {}px; font-weight: {}; line-height: {}; }}\n",
            level, font, h.font_size, h.font_weight, h.line_height
        ));
    }

    css.push_str(&format!(
        "pre, code {{ font-family: \"{}\", monospace; }}\n",
        code_font
    ));

    css
}

/// Cached system font database — loading system fonts is expensive (~200ms),
/// so we do it once and reuse for all SVG processing during an export.
use std::sync::{Arc, OnceLock};
static FONTDB: OnceLock<Arc<fontdb::Database>> = OnceLock::new();

fn shared_fontdb() -> Arc<fontdb::Database> {
    FONTDB.get_or_init(|| {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        Arc::new(db)
    }).clone()
}

/// Pre-process an SVG string: parse with usvg + system fonts so that `<text>`
/// elements are converted to `<path>`. Typst's built-in usvg instance lacks
/// font access, causing all SVG text to be silently dropped.
pub(crate) fn preprocess_svg_text(svg_str: &str) -> Vec<u8> {
    let mut opt = usvg::Options::default();
    opt.fontdb = shared_fontdb();

    match usvg::Tree::from_str(svg_str, &opt) {
        Ok(tree) => tree.to_string(&usvg::WriteOptions::default()).into_bytes(),
        Err(e) => {
            log::warn!("[export] SVG text preprocessing failed: {}", e);
            svg_str.as_bytes().to_vec()
        }
    }
}

/// Convert an SVG string to PNG bytes at 2x scale for DOCX/PPTX export.
/// These formats don't support SVG natively — they need raster images.
/// Returns (png_bytes, width_px, height_px) at the original SVG dimensions.
pub(crate) fn svg_to_png(svg_str: &str) -> Option<(Vec<u8>, u32, u32)> {
    let mut opt = usvg::Options::default();
    opt.fontdb = shared_fontdb();

    let tree = usvg::Tree::from_str(svg_str, &opt).ok()?;
    let size = tree.size();
    let orig_w = size.width() as u32;
    let orig_h = size.height() as u32;
    let scale = 2.0; // 2x for print quality
    let width = (size.width() * scale) as u32;
    let height = (size.height() * scale) as u32;

    let mut pixmap = resvg::tiny_skia::Pixmap::new(width, height)?;
    pixmap.fill(resvg::tiny_skia::Color::WHITE);
    let transform = resvg::tiny_skia::Transform::from_scale(scale, scale);
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    Some((pixmap.encode_png().ok()?, orig_w, orig_h))
}

/// Largest image file the PDF export reads into memory.
const MAX_PDF_IMAGE_BYTES: u64 = 64 * 1024 * 1024;

/// Whether an image destination points somewhere other than a local file.
/// Mirrors what the editor passes through untouched (`resolveImageSrc`).
fn is_remote_image_url(url: &str) -> bool {
    let lower = url.trim_start().to_ascii_lowercase();
    ["http://", "https://", "data:", "blob:", "asset:"]
        .iter()
        .any(|scheme| lower.starts_with(scheme))
        || lower.contains("://")
}

/// Whether images may be read from anywhere under `dir`. A root that is the
/// filesystem root, the home folder or an ancestor of it would let a document
/// the user did not write pull any image on the machine, or in the home
/// folder, into its PDF. `dir` and `home` are canonical paths.
fn is_usable_image_root(dir: &std::path::Path, home: Option<&std::path::Path>) -> bool {
    dir.parent().is_some() && !home.is_some_and(|home| home.starts_with(dir))
}

/// Loads the local images a document references into the Typst world.
///
/// Typst compiles against an in-memory world and aborts the whole compile on
/// an image it cannot load, so every Markdown image goes through
/// [`PdfImageLoader::resolve`]: an image that loads is registered under a
/// generated name, and for anything else the converter writes a placeholder.
///
/// A destination is resolved the way the editor shows it, relative to the
/// document's folder, with the project root as a second base (drawing and
/// chart sidecars are written relative to it). Whatever the destination says
/// (`..`, an absolute path, a symlink), only a file that really lies inside
/// one of those two folders is read. Either folder is ignored when it is too
/// wide to be a root (see [`is_usable_image_root`]).
struct PdfImageLoader<'w> {
    world: &'w NotesageWorld,
    /// Canonical folder of the exported document.
    document_dir: Option<PathBuf>,
    /// Canonical project root.
    project_root: Option<PathBuf>,
    /// Canonical file → generated Typst path (`None`: Typst cannot use it).
    loaded: std::collections::HashMap<PathBuf, Option<String>>,
}

impl<'w> PdfImageLoader<'w> {
    fn new(world: &'w NotesageWorld, project_root: Option<&str>, document_path: Option<&str>) -> Self {
        Self::with_home(world, project_root, document_path, dirs::home_dir().as_deref())
    }

    /// `home` is the user's home folder, a parameter so tests need not touch `$HOME`.
    fn with_home(
        world: &'w NotesageWorld,
        project_root: Option<&str>,
        document_path: Option<&str>,
        home: Option<&std::path::Path>,
    ) -> Self {
        let home = home.map(|home| home.canonicalize().unwrap_or_else(|_| home.to_path_buf()));
        let usable_root = |dir: &std::path::Path| {
            let dir = dir.is_absolute().then(|| dir.canonicalize().ok()).flatten()?;
            is_usable_image_root(&dir, home.as_deref()).then_some(dir)
        };
        Self {
            world,
            document_dir: document_path
                .and_then(|path| std::path::Path::new(path).parent())
                .and_then(&usable_root),
            project_root: project_root
                .map(std::path::Path::new)
                .and_then(&usable_root),
            loaded: std::collections::HashMap::new(),
        }
    }

    /// The Typst path of the image at `url`, loading the file on first use.
    /// The file is remembered by its canonical path, so one image written in
    /// several ways (`a.png`, `./a.png`) is read and registered once.
    fn resolve(&mut self, url: &str) -> Option<String> {
        let file = self.locate(url)?;
        if let Some(known) = self.loaded.get(&file) {
            return known.clone();
        }
        let name = self.load(&file);
        self.loaded.insert(file, name.clone());
        name
    }

    fn load(&self, file: &std::path::Path) -> Option<String> {
        let metadata = std::fs::metadata(file).ok()?;
        if !metadata.is_file() || metadata.len() > MAX_PDF_IMAGE_BYTES {
            return None;
        }
        let data = std::fs::read(file).ok()?;

        // Typst picks the decoder from the file extension before it looks at
        // the bytes. A generated name without one makes it go by content, so a
        // JPEG saved as `.png` still loads. SVG is the exception: it is only
        // recognised from content when its namespace is near the start.
        let base = format!("/document-image-{}", self.loaded.len());
        let extension = file
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase());
        let mut names = Vec::new();
        if let Some(ext) = extension.filter(|ext| ext == "svg" || ext == "svgz") {
            names.push(format!("{}.{}", base, ext));
        }
        names.push(base);

        names.into_iter().find(|name| self.typst_can_render(name, &data))
    }

    /// The file `url` refers to, if it exists inside the document's folder or
    /// the project root.
    fn locate(&self, url: &str) -> Option<PathBuf> {
        if is_remote_image_url(url) {
            return None;
        }
        // The editor percent-encodes spaces in image paths; a file may also
        // really be named with a `%`, so the spelling as written is tried too.
        let decoded = urlencoding::decode(url).ok().map(|path| path.into_owned());
        let spellings = [decoded.as_deref().filter(|path| *path != url), Some(url)];

        let found = spellings
            .into_iter()
            .flatten()
            .flat_map(|path| self.candidates(path))
            .filter_map(|candidate| candidate.canonicalize().ok())
            .find(|file| self.is_inside_roots(file));
        found
    }

    fn candidates(&self, path: &str) -> Vec<PathBuf> {
        let mut candidates = Vec::new();
        if let Some(from_root) = path.strip_prefix('/') {
            // A leading slash is either relative to the project root (drawing
            // sidecars: `/.notesage/drawings/a.svg`) or a filesystem path
            // (pasted images are referenced by their absolute path).
            if let Some(root) = &self.project_root {
                candidates.push(root.join(from_root));
            }
            candidates.push(PathBuf::from(path));
        } else {
            if let Some(dir) = &self.document_dir {
                candidates.push(dir.join(path));
            }
            if let Some(root) = &self.project_root {
                candidates.push(root.join(path));
            }
        }
        candidates
    }

    /// `file` must be canonical: `..` and symlinks are resolved before the
    /// containment check, so neither can lead out of the two folders.
    fn is_inside_roots(&self, file: &std::path::Path) -> bool {
        [&self.document_dir, &self.project_root]
            .into_iter()
            .flatten()
            .any(|root| file.starts_with(root))
    }

    /// Register `data` under `name` if Typst can lay it out as an image. Typst
    /// itself is asked, by compiling a one-image document in the same world:
    /// that covers every way an image can fail to compile (unknown format,
    /// corrupt data, an SVG linking to a file the world does not hold). The
    /// decode is memoized by Typst, so the real compile does not repeat it.
    fn typst_can_render(&self, name: &str, data: &[u8]) -> bool {
        self.world.add_file(name, data.to_vec());
        self.world.set_main_source(format!("#image(\"{}\")", name));
        if self.world.compile().is_ok() {
            return true;
        }
        self.world.remove_file(name);
        false
    }
}

/// Write binary data to a file on disk.
#[tauri::command]
pub async fn save_binary_file(path: String, data: Vec<u8>) -> Result<(), String> {
    std::fs::write(&path, &data).map_err(|e| format!("Failed to write file: {}", e))
}

// --- PPTX Template Management ---

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PptxTemplateInfo {
    pub id: String,
    pub name: String,
    pub scope: String,
    pub path: String,
    pub date_added: String,
}

/// Built-in PPTX template definitions.
const BUILTIN_PPTX_TEMPLATES: &[(&str, &str)] = &[
    ("simple", "Simple"),
    ("business", "Business"),
    ("report", "Report"),
];

/// Sanitize a filename: keep only alphanumeric, hyphens, and underscores.
fn sanitize_filename(name: &str) -> String {
    let stem = std::path::Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(name);
    let sanitized: String = stem
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "template".to_string()
    } else {
        sanitized
    }
}

/// Resolve the templates directory for a given scope.
///
/// New paths (post-migration, issue #172):
///   - project scope: `<root>/templates/`          (was `.notesage/pptx-templates/`)
///   - global scope:  `~/Notesage/templates/`       (was `~/.notesage/pptx-templates/`)
fn templates_dir(scope: &str, project_root: Option<&str>) -> Result<PathBuf, String> {
    match scope {
        "global" => {
            let home = dirs::home_dir().ok_or("Could not determine home directory")?;
            Ok(home.join("Notesage").join("templates"))
        }
        "project" => {
            let root = project_root.ok_or("project_root is required for project scope")?;
            Ok(PathBuf::from(root).join("templates"))
        }
        _ => Err(format!("Invalid scope: {}", scope)),
    }
}

/// Result of migrating user content for a single folder.
#[derive(Debug, Serialize)]
pub struct MigrateFolderResult {
    /// Number of individual files (or directories) that were moved.
    pub migrated: u32,
    /// Names of sub-directories that had a collision (destination already existed with content).
    pub collisions: Vec<String>,
}

/// Migrate a single folder's user content out of hidden `.notesage/` subdirectories into
/// user-visible sibling folders (issue #172).
///
/// Moves:
///   `<folder>/.notesage/research/`       → `<folder>/research/`
///   `<folder>/.notesage/pptx-templates/` → `<folder>/templates/`
///
/// Returns a [`MigrateFolderResult`] describing what happened.
/// - Skips a source if it does not exist.
/// - Reports a collision (but does NOT hard-error) if the destination already contains files.
/// - Removes the source directory after a successful rename.
pub fn migrate_folder_user_content(folder: &std::path::Path) -> Result<MigrateFolderResult, String> {
    let mut result = MigrateFolderResult {
        migrated: 0,
        collisions: Vec::new(),
    };

    let migrations: &[(&str, &str)] = &[
        // (old relative path inside .notesage, new visible folder name)
        (".notesage/research", "research"),
        (".notesage/pptx-templates", "templates"),
    ];

    for (old_rel, new_name) in migrations {
        let old_path = folder.join(old_rel);
        let new_path = folder.join(new_name);

        // Skip if old path doesn't exist
        if !old_path.exists() {
            continue;
        }

        // Skip if destination already has content (collision)
        if new_path.exists() {
            let has_content = std::fs::read_dir(&new_path)
                .map(|mut d| d.next().is_some())
                .unwrap_or(false);
            if has_content {
                result.collisions.push(new_name.to_string());
                continue;
            }
        }

        // Rename old → new (fast path, same filesystem)
        std::fs::rename(&old_path, &new_path)
            .map_err(|e| format!("Failed to move {:?} to {:?}: {}", old_path, new_path, e))?;
        result.migrated += 1;
    }

    Ok(result)
}

/// Tauri command: run the user-content path migration for a single folder.
///
/// Returns `{ migrated: u32, collisions: Vec<String> }`.
#[tauri::command]
pub async fn migrate_user_content_paths(
    folder_path: String,
) -> Result<MigrateFolderResult, String> {
    let path = std::path::Path::new(&folder_path);
    migrate_folder_user_content(path)
}

/// Read the templates.json index from a directory. Returns empty vec if file doesn't exist.
fn read_templates_index(dir: &PathBuf) -> Vec<PptxTemplateInfo> {
    let index_path = dir.join("templates.json");
    if !index_path.exists() {
        return Vec::new();
    }
    match std::fs::read_to_string(&index_path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

/// Write the templates.json index to a directory.
fn write_templates_index(dir: &PathBuf, templates: &[PptxTemplateInfo]) -> Result<(), String> {
    let index_path = dir.join("templates.json");
    let json = serde_json::to_string_pretty(templates)
        .map_err(|e| format!("Failed to serialize templates index: {}", e))?;
    std::fs::write(&index_path, json)
        .map_err(|e| format!("Failed to write templates index: {}", e))
}

/// Import a user PPTX template file into the global or project templates directory.
#[tauri::command]
pub async fn import_pptx_template(
    source_path: String,
    scope: String,
    project_root: Option<String>,
) -> Result<PptxTemplateInfo, String> {
    // Validate source file exists
    let source = PathBuf::from(&source_path);
    if !source.exists() {
        return Err(format!("Source file does not exist: {}", source_path));
    }

    // Validate it's a valid ZIP (PPTX magic bytes PK\x03\x04)
    let header = std::fs::read(&source)
        .map_err(|e| format!("Failed to read source file: {}", e))?;
    if header.len() < 4 || &header[..4] != b"PK\x03\x04" {
        return Err("Invalid PPTX file: not a valid ZIP archive".to_string());
    }

    // Determine target directory
    let dir = templates_dir(&scope, project_root.as_deref())?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create templates directory: {}", e))?;

    // Sanitize filename and build target path
    let original_name = source
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("template.pptx")
        .to_string();
    let id = sanitize_filename(&original_name);
    let target_filename = format!("{}.pptx", id);
    let target_path = dir.join(&target_filename);

    // Copy the file
    std::fs::copy(&source, &target_path)
        .map_err(|e| format!("Failed to copy template file: {}", e))?;

    // Build template info
    let now = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S")
        .to_string();
    let info = PptxTemplateInfo {
        id: id.clone(),
        name: original_name,
        scope: scope.clone(),
        path: target_path.to_string_lossy().to_string(),
        date_added: now,
    };

    // Update templates.json index
    let mut templates = read_templates_index(&dir);
    // Remove existing entry with same id (overwrite)
    templates.retain(|t| t.id != id);
    templates.push(info.clone());
    write_templates_index(&dir, &templates)?;

    Ok(info)
}

/// List all available PPTX templates (built-in + global user + project user).
/// Project templates with the same id override global ones.
#[tauri::command]
pub async fn list_pptx_templates(
    project_root: Option<String>,
) -> Result<Vec<PptxTemplateInfo>, String> {
    let mut result: Vec<PptxTemplateInfo> = Vec::new();

    // 1. Built-in templates
    for (id, name) in BUILTIN_PPTX_TEMPLATES {
        result.push(PptxTemplateInfo {
            id: id.to_string(),
            name: name.to_string(),
            scope: "builtin".to_string(),
            path: String::new(),
            date_added: String::new(),
        });
    }

    // 2. Global user templates
    if let Ok(global_dir) = templates_dir("global", None) {
        let global_templates = read_templates_index(&global_dir);
        for t in global_templates {
            // Override built-in with same id
            result.retain(|existing| existing.id != t.id);
            result.push(t);
        }
    }

    // 3. Project user templates
    if let Some(ref root) = project_root {
        if let Ok(project_dir) = templates_dir("project", Some(root)) {
            let project_templates = read_templates_index(&project_dir);
            for t in project_templates {
                // Override global/builtin with same id
                result.retain(|existing| existing.id != t.id);
                result.push(t);
            }
        }
    }

    Ok(result)
}

/// Delete a user-uploaded PPTX template.
#[tauri::command]
pub async fn delete_pptx_template(
    template_id: String,
    scope: String,
    project_root: Option<String>,
) -> Result<(), String> {
    if scope == "builtin" {
        return Err("Cannot delete built-in templates".to_string());
    }

    let dir = templates_dir(&scope, project_root.as_deref())?;

    // Remove the .pptx file
    let file_path = dir.join(format!("{}.pptx", template_id));
    if file_path.exists() {
        std::fs::remove_file(&file_path)
            .map_err(|e| format!("Failed to delete template file: {}", e))?;
    }

    // Remove from templates.json index
    let mut templates = read_templates_index(&dir);
    templates.retain(|t| t.id != template_id);
    write_templates_index(&dir, &templates)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_filename_basic() {
        assert_eq!(sanitize_filename("my-template.pptx"), "my-template");
        assert_eq!(sanitize_filename("My Template.pptx"), "My_Template");
        assert_eq!(sanitize_filename("hello_world"), "hello_world");
    }

    #[test]
    fn test_sanitize_filename_special_chars() {
        assert_eq!(sanitize_filename("a@b#c$d.pptx"), "a_b_c_d");
        // Accented chars are alphanumeric in Unicode, so they're preserved
        assert_eq!(sanitize_filename("café résumé.pptx"), "café_résumé");
    }

    #[test]
    fn test_sanitize_filename_empty() {
        // "..." → file_stem is ".." → dots become underscores → "__"
        assert_eq!(sanitize_filename("..."), "__");
        // ".pptx" → file_stem is None/empty, falls back to full name → "_pptx"
        assert_eq!(sanitize_filename(".pptx"), "_pptx");
        // Truly empty string
        assert_eq!(sanitize_filename(""), "template");
    }

    #[test]
    fn test_sanitize_filename_preserves_valid() {
        assert_eq!(sanitize_filename("ABC-123_test.pptx"), "ABC-123_test");
    }

    #[test]
    fn test_templates_index_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let dir_path = dir.path().to_path_buf();

        let templates = vec![
            PptxTemplateInfo {
                id: "test-1".to_string(),
                name: "Test One.pptx".to_string(),
                scope: "global".to_string(),
                path: "/tmp/test-1.pptx".to_string(),
                date_added: "2026-03-30T12:00:00".to_string(),
            },
            PptxTemplateInfo {
                id: "test-2".to_string(),
                name: "Test Two.pptx".to_string(),
                scope: "global".to_string(),
                path: "/tmp/test-2.pptx".to_string(),
                date_added: "2026-03-30T13:00:00".to_string(),
            },
        ];

        write_templates_index(&dir_path, &templates).unwrap();
        let loaded = read_templates_index(&dir_path);

        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].id, "test-1");
        assert_eq!(loaded[0].name, "Test One.pptx");
        assert_eq!(loaded[1].id, "test-2");
    }

    #[test]
    fn test_read_templates_index_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let dir_path = dir.path().to_path_buf();
        let loaded = read_templates_index(&dir_path);
        assert!(loaded.is_empty());
    }

    #[test]
    fn test_read_templates_index_invalid_json() {
        let dir = tempfile::tempdir().unwrap();
        let dir_path = dir.path().to_path_buf();
        std::fs::write(dir_path.join("templates.json"), "not json").unwrap();
        let loaded = read_templates_index(&dir_path);
        assert!(loaded.is_empty());
    }

    #[tokio::test]
    async fn test_list_builtin_templates() {
        let result = list_pptx_templates(None).await.unwrap();
        assert!(result.len() >= 3);

        let ids: Vec<&str> = result.iter().map(|t| t.id.as_str()).collect();
        assert!(ids.contains(&"simple"));
        assert!(ids.contains(&"business"));
        assert!(ids.contains(&"report"));

        let simple = result.iter().find(|t| t.id == "simple").unwrap();
        assert_eq!(simple.scope, "builtin");
        assert!(simple.path.is_empty());
        assert!(simple.date_added.is_empty());
    }

    #[tokio::test]
    async fn test_import_invalid_file() {
        let dir = tempfile::tempdir().unwrap();
        let bad_file = dir.path().join("not-a-pptx.pptx");
        std::fs::write(&bad_file, b"this is not a zip").unwrap();

        let result = import_pptx_template(
            bad_file.to_string_lossy().to_string(),
            "global".to_string(),
            None,
        )
        .await;

        assert!(result.is_err());
        assert!(result.unwrap_err().contains("not a valid ZIP"));
    }

    #[tokio::test]
    async fn test_import_and_delete_template() {
        let dir = tempfile::tempdir().unwrap();

        // Create a fake PPTX file (valid ZIP magic bytes)
        let source_file = dir.path().join("My Template.pptx");
        let mut data = vec![0x50, 0x4B, 0x03, 0x04]; // PK\x03\x04
        data.extend_from_slice(&[0u8; 100]);
        std::fs::write(&source_file, &data).unwrap();

        // Create a target directory to use as "home"
        let templates_root = dir.path().join("project-root");
        std::fs::create_dir_all(&templates_root).unwrap();

        let result = import_pptx_template(
            source_file.to_string_lossy().to_string(),
            "project".to_string(),
            Some(templates_root.to_string_lossy().to_string()),
        )
        .await
        .unwrap();

        assert_eq!(result.id, "My_Template");
        assert_eq!(result.name, "My Template.pptx");
        assert_eq!(result.scope, "project");
        assert!(!result.date_added.is_empty());

        // Verify the file was copied to the new visible path
        let expected_path = templates_root
            .join("templates")
            .join("My_Template.pptx");
        assert!(expected_path.exists(), "template must be in <root>/templates/");

        // Verify templates.json was created
        let index = read_templates_index(&templates_root.join("templates"));
        assert_eq!(index.len(), 1);
        assert_eq!(index[0].id, "My_Template");

        // Delete the template
        delete_pptx_template(
            "My_Template".to_string(),
            "project".to_string(),
            Some(templates_root.to_string_lossy().to_string()),
        )
        .await
        .unwrap();

        assert!(!expected_path.exists());
        let index = read_templates_index(&templates_root.join("templates"));
        assert!(index.is_empty());
    }

    #[tokio::test]
    async fn test_list_with_project_override() {
        let dir = tempfile::tempdir().unwrap();
        let project_root = dir.path().join("project");
        // New visible path: <root>/templates/ (not .notesage/pptx-templates/)
        let project_templates_dir = project_root.join("templates");
        std::fs::create_dir_all(&project_templates_dir).unwrap();

        // Add a project template that overrides the built-in "simple"
        let templates = vec![PptxTemplateInfo {
            id: "simple".to_string(),
            name: "Custom Simple.pptx".to_string(),
            scope: "project".to_string(),
            path: project_templates_dir
                .join("simple.pptx")
                .to_string_lossy()
                .to_string(),
            date_added: "2026-03-30T12:00:00".to_string(),
        }];
        write_templates_index(&project_templates_dir, &templates).unwrap();

        let result = list_pptx_templates(Some(
            project_root.to_string_lossy().to_string(),
        ))
        .await
        .unwrap();

        // "simple" should be the project version, not builtin
        let simple = result.iter().find(|t| t.id == "simple").unwrap();
        assert_eq!(simple.scope, "project");
        assert_eq!(simple.name, "Custom Simple.pptx");

        // Other builtins should still be present
        assert!(result.iter().any(|t| t.id == "business" && t.scope == "builtin"));
        assert!(result.iter().any(|t| t.id == "report" && t.scope == "builtin"));
    }

    #[tokio::test]
    async fn test_delete_builtin_rejected() {
        let result = delete_pptx_template(
            "simple".to_string(),
            "builtin".to_string(),
            None,
        )
        .await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("Cannot delete built-in"));
    }

    #[test]
    fn test_generate_html_typography_css_default_presets() {
        let presets = TypographyPresets::default();
        let css = generate_html_typography_css(&presets);

        // Body style
        assert!(css.contains("font-family:"), "should set body font-family");
        assert!(css.contains("Inter"), "should reference Inter font");
        assert!(css.contains("font-size: 16px"), "should set 16px body size");
        assert!(css.contains("line-height: 1.7"), "should set 1.7 line-height");

        // Paragraph spacing
        assert!(css.contains("margin-bottom: 0.75em"), "should set paragraph spacing");

        // All 6 heading levels
        for level in 1..=6 {
            assert!(
                css.contains(&format!("h{} {{", level)),
                "should contain h{} rule",
                level
            );
        }

        // Code font
        assert!(css.contains("JetBrains Mono"), "should reference code font");
        assert!(css.contains("pre, code"), "should style pre and code elements");
    }

    #[test]
    fn test_generate_html_typography_css_custom_presets() {
        use crate::export::typography::TextStyle;

        let presets = TypographyPresets {
            paragraph: TextStyle {
                font_family: "Source Serif 4".to_string(),
                font_size: 18.0,
                font_weight: 400,
                line_height: 1.8,
                paragraph_spacing: 1.2,
            },
            heading1: TextStyle {
                font_family: "Source Serif 4".to_string(),
                font_size: 36.0,
                font_weight: 700,
                line_height: 1.2,
                paragraph_spacing: 0.5,
            },
            code_font_family: "Fira Code".to_string(),
            ..TypographyPresets::default()
        };
        let css = generate_html_typography_css(&presets);

        assert!(css.contains("Source Serif 4"), "should use custom body font");
        assert!(css.contains("font-size: 18px"), "should use custom body size");
        assert!(css.contains("line-height: 1.8"), "should use custom line-height");
        assert!(css.contains("margin-bottom: 1.2em"), "should use custom paragraph spacing");
        assert!(css.contains("font-size: 36px"), "should use custom h1 size");
        assert!(css.contains("Fira Code"), "should use custom code font");
    }

    #[test]
    fn test_generate_html_typography_css_heading_properties() {
        let presets = TypographyPresets::default();
        let css = generate_html_typography_css(&presets);

        // h1 should have weight 700 (bold)
        assert!(css.contains("font-weight: 700"), "h1 should be bold");
        // h2 should have weight 600
        assert!(css.contains("font-weight: 600"), "h2+ should be semibold");
        // h1 font-size should be 32px
        assert!(css.contains("font-size: 32px"), "h1 should be 32px");
        // h6 font-size should be 14px
        assert!(css.contains("font-size: 14px"), "h6 should be 14px");
    }

    // --- RED tests: user-visible paths for research and PPTX templates ---

    /// Per-project PPTX templates must land in `<root>/templates/` (not `.notesage/pptx-templates/`).
    #[test]
    fn test_templates_dir_project_uses_visible_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let result = templates_dir("project", Some(&root)).unwrap();
        let expected = dir.path().join("templates");
        assert_eq!(
            result, expected,
            "project templates_dir must be <root>/templates/, not .notesage/pptx-templates/"
        );
    }

    /// Global PPTX templates must land in `~/Notesage/templates/` (not `~/.notesage/pptx-templates/`).
    #[test]
    fn test_templates_dir_global_uses_notesage_folder() {
        let result = templates_dir("global", None).unwrap();
        let result_str = result.to_string_lossy();
        assert!(
            result_str.ends_with("/Notesage/templates"),
            "global templates_dir must end with /Notesage/templates, got: {}",
            result_str
        );
        assert!(
            !result_str.contains("/.notesage/"),
            "global templates_dir must NOT contain /.notesage/, got: {}",
            result_str
        );
    }

    /// Migration: moves research files from `.notesage/research/` to `research/` when `research/`
    /// does not already exist with other content.
    #[test]
    fn test_migrate_research_moves_to_visible_folder() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();

        // Create old-path research file
        let old_research = folder.join(".notesage").join("research");
        std::fs::create_dir_all(&old_research).unwrap();
        std::fs::write(old_research.join("note.md"), "# Research Note").unwrap();

        let result = migrate_folder_user_content(folder);
        assert!(result.is_ok(), "migration should succeed: {:?}", result);

        // New path must exist
        let new_research = folder.join("research");
        assert!(new_research.exists(), "research/ must exist after migration");
        assert!(
            new_research.join("note.md").exists(),
            "research/note.md must exist after migration"
        );

        // Old path must be gone
        assert!(
            !old_research.exists(),
            ".notesage/research/ must be removed after migration"
        );
    }

    /// Migration: moves pptx-templates from `.notesage/pptx-templates/` to `templates/` when
    /// `templates/` does not already exist with other content.
    #[test]
    fn test_migrate_pptx_templates_moves_to_visible_folder() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();

        // Create old-path templates
        let old_templates = folder.join(".notesage").join("pptx-templates");
        std::fs::create_dir_all(&old_templates).unwrap();
        let mut pptx_data = vec![0x50, 0x4B, 0x03, 0x04];
        pptx_data.extend_from_slice(&[0u8; 100]);
        std::fs::write(old_templates.join("my-template.pptx"), &pptx_data).unwrap();
        let index = vec![PptxTemplateInfo {
            id: "my-template".to_string(),
            name: "My Template.pptx".to_string(),
            scope: "project".to_string(),
            path: old_templates.join("my-template.pptx").to_string_lossy().to_string(),
            date_added: "2026-01-01T00:00:00".to_string(),
        }];
        write_templates_index(&old_templates, &index).unwrap();

        let result = migrate_folder_user_content(folder);
        assert!(result.is_ok(), "migration should succeed: {:?}", result);

        let new_templates = folder.join("templates");
        assert!(new_templates.exists(), "templates/ must exist after migration");
        assert!(
            new_templates.join("my-template.pptx").exists(),
            "templates/my-template.pptx must exist after migration"
        );
        assert!(
            !old_templates.exists(),
            ".notesage/pptx-templates/ must be removed after migration"
        );
    }

    /// Migration: does NOT clobber an existing `research/` folder that has content.
    #[test]
    fn test_migrate_research_skips_if_destination_has_content() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();

        // Pre-existing research/ with unrelated content
        let new_research = folder.join("research");
        std::fs::create_dir_all(&new_research).unwrap();
        std::fs::write(new_research.join("existing.md"), "# Already here").unwrap();

        // Old path research file
        let old_research = folder.join(".notesage").join("research");
        std::fs::create_dir_all(&old_research).unwrap();
        std::fs::write(old_research.join("old.md"), "# Old Note").unwrap();

        let result = migrate_folder_user_content(folder);
        // Should return a collision warning (not an error)
        assert!(result.is_ok(), "migration with collision should not hard-error");

        // Old path must NOT have been removed
        assert!(
            old_research.exists(),
            ".notesage/research/ must remain when research/ already has content"
        );
        // New path must not be polluted
        assert!(
            !new_research.join("old.md").exists(),
            "research/old.md must NOT be copied when research/ already has content"
        );
    }

    /// Migration: empty source dirs are silently skipped (nothing to migrate).
    #[test]
    fn test_migrate_nothing_when_old_path_absent() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        // No .notesage/research or .notesage/pptx-templates — migration is a no-op
        let result = migrate_folder_user_content(folder);
        assert!(result.is_ok(), "migration must succeed when old paths are absent");
    }

    /// After migration, `import_pptx_template` with scope "project" saves to
    /// `<root>/templates/` (not `.notesage/pptx-templates/`).
    #[tokio::test]
    async fn test_import_pptx_template_uses_new_path() {
        let dir = tempfile::tempdir().unwrap();
        let source_file = dir.path().join("sample.pptx");
        let mut data = vec![0x50, 0x4B, 0x03, 0x04];
        data.extend_from_slice(&[0u8; 100]);
        std::fs::write(&source_file, &data).unwrap();

        let project_root = dir.path().join("project");
        std::fs::create_dir_all(&project_root).unwrap();

        let result = import_pptx_template(
            source_file.to_string_lossy().to_string(),
            "project".to_string(),
            Some(project_root.to_string_lossy().to_string()),
        )
        .await
        .unwrap();

        // Must be in <root>/templates/, not <root>/.notesage/pptx-templates/
        let expected_dir = project_root.join("templates");
        assert!(
            result.path.starts_with(expected_dir.to_string_lossy().as_ref()),
            "import must save to <root>/templates/, got: {}",
            result.path
        );
        assert!(
            !result.path.contains("/.notesage/"),
            "import must NOT save to .notesage/, got: {}",
            result.path
        );
    }

    // --- PDF export: images referenced from the document ---

    /// A small valid PNG.
    fn sample_png() -> Vec<u8> {
        let mut pixmap = resvg::tiny_skia::Pixmap::new(48, 48).unwrap();
        for (i, px) in pixmap.data_mut().chunks_exact_mut(4).enumerate() {
            let v = (i as u32).wrapping_mul(2654435761).to_le_bytes();
            px.copy_from_slice(&[v[0], v[1], v[2], 255]);
        }
        pixmap.encode_png().unwrap()
    }

    /// Export `markdown` as the document at `document` inside `project_root`.
    async fn pdf_for(
        markdown: &str,
        project_root: Option<&std::path::Path>,
        document: Option<&std::path::Path>,
    ) -> Result<Vec<u8>, String> {
        export_pdf(
            markdown.to_string(),
            "Test".to_string(),
            "clean".to_string(),
            false,
            false,
            "a4".to_string(),
            project_root.map(|p| p.to_string_lossy().to_string()),
            None,
            None,
            None,
            document.map(|p| p.to_string_lossy().to_string()),
        )
        .await
    }

    /// Whether the PDF carries an embedded raster image (an image XObject;
    /// a stream's dictionary is never compressed, so the marker is findable).
    fn has_embedded_image(pdf: &[u8]) -> bool {
        const MARKER: &[u8] = b"/Subtype /Image";
        pdf.windows(MARKER.len()).any(|w| w == MARKER)
    }

    /// A project folder with a note in `notes/` and the files given, each
    /// created with the sample PNG as its content.
    fn project_with_images(images: &[&str]) -> (tempfile::TempDir, PathBuf) {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("notes")).unwrap();
        for image in images {
            let path = project.path().join(image);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, sample_png()).unwrap();
        }
        let document = project.path().join("notes/trip.md");
        std::fs::write(&document, "").unwrap();
        (project, document)
    }

    #[tokio::test]
    async fn pdf_export_embeds_a_local_image() {
        // Relative to the project root, the only base the export knew before
        // it was told where the document is.
        let (project, _) = project_with_images(&["images/photo.png"]);

        let pdf = pdf_for("# Trip\n\n![photo](images/photo.png)\n\nAfter.", Some(project.path()), None)
            .await
            .expect("a note with an ordinary image must export");

        assert_eq!(&pdf[0..5], b"%PDF-");
        assert!(has_embedded_image(&pdf), "the image is missing from the PDF");
    }

    #[tokio::test]
    async fn pdf_export_resolves_images_relative_to_the_document() {
        // What the editor writes: a path relative to the note's own folder.
        let (project, document) = project_with_images(&["images/photo.png", "notes/assets/local.png"]);

        for markdown in ["![photo](../images/photo.png)", "![](./assets/local.png)", "![](assets/local.png)"] {
            let pdf = pdf_for(markdown, Some(project.path()), Some(&document))
                .await
                .unwrap_or_else(|e| panic!("{markdown} failed: {e}"));
            assert!(has_embedded_image(&pdf), "{markdown} was not embedded");
        }

        // A note that is not part of any project.
        let pdf = pdf_for("![](assets/local.png)", None, Some(&document)).await.unwrap();
        assert!(has_embedded_image(&pdf));
    }

    #[tokio::test]
    async fn pdf_export_embeds_a_pasted_image_referenced_by_absolute_path() {
        let (project, document) = project_with_images(&["notes/.notesage/images/abc.png"]);
        let absolute = project.path().join("notes/.notesage/images/abc.png");

        let pdf = pdf_for(
            &format!("![pasted-image.png]({})", absolute.display()),
            Some(project.path()),
            Some(&document),
        )
        .await
        .unwrap();

        assert!(has_embedded_image(&pdf));
    }

    #[tokio::test]
    async fn pdf_export_resolves_paths_with_spaces_and_percent_encoding() {
        let (project, document) = project_with_images(&["notes/my photos/día 1.png", "notes/100%25.png"]);

        for markdown in [
            // As the editor writes it to the exported Markdown.
            "![a](my photos/día 1.png)",
            "![a](my photos/día 1.png \"A title\")",
            // As other tools write it.
            "![a](my%20photos/d%C3%ADa%201.png)",
            "![a](<my photos/día 1.png>)",
            // A file whose real name contains an escape sequence.
            "![a](100%25.png)",
        ] {
            let pdf = pdf_for(markdown, Some(project.path()), Some(&document))
                .await
                .unwrap_or_else(|e| panic!("{markdown} failed: {e}"));
            assert!(has_embedded_image(&pdf), "{markdown} was not embedded");
        }
    }

    #[tokio::test]
    async fn pdf_export_survives_a_missing_image() {
        let (project, document) = project_with_images(&[]);

        let pdf = pdf_for("Before.\n\n![gone](images/gone.png)\n\nAfter.", Some(project.path()), Some(&document))
            .await
            .expect("a missing image must not fail the export");

        assert_eq!(&pdf[0..5], b"%PDF-");
        assert!(!has_embedded_image(&pdf));
    }

    #[tokio::test]
    async fn pdf_export_survives_a_remote_image() {
        let (project, document) = project_with_images(&[]);

        let pdf = pdf_for(
            "![logo](https://example.com/logo.png)\n\n![](http://example.com/a.jpg)\n\n![](data:image/png;base64,AAAA)",
            Some(project.path()),
            Some(&document),
        )
        .await
        .expect("a remote image must not fail the export");

        assert_eq!(&pdf[0..5], b"%PDF-");
        assert!(!has_embedded_image(&pdf));
    }

    #[tokio::test]
    async fn pdf_export_survives_an_image_typst_cannot_decode() {
        let (project, document) = project_with_images(&[]);
        std::fs::write(project.path().join("notes/broken.png"), b"this is not a picture").unwrap();
        std::fs::write(project.path().join("notes/cut.png"), &sample_png()[..40]).unwrap();
        std::fs::write(project.path().join("notes/broken.svg"), b"<svg xmlns=\"http://www.w3.org/2000/svg\"><g>").unwrap();
        std::fs::create_dir_all(project.path().join("notes/folder.png")).unwrap();

        let pdf = pdf_for(
            "![a](broken.png)\n\n![b](cut.png)\n\n![c](broken.svg)\n\n![d](folder.png)",
            Some(project.path()),
            Some(&document),
        )
        .await
        .expect("an undecodable image must not fail the export");

        assert_eq!(&pdf[0..5], b"%PDF-");
        assert!(!has_embedded_image(&pdf));
    }

    #[tokio::test]
    async fn pdf_export_goes_by_content_when_the_extension_is_wrong() {
        // A PNG saved under a JPEG name: the editor shows it, so the PDF should too.
        let (project, document) = project_with_images(&["notes/really-a-png.jpg"]);

        let pdf = pdf_for("![](really-a-png.jpg)", Some(project.path()), Some(&document)).await.unwrap();

        assert!(has_embedded_image(&pdf));
    }

    #[tokio::test]
    async fn pdf_export_does_not_read_images_outside_the_document_folders() {
        // outside/        <- neither the project nor the note's folder
        //   secret.png
        //   project/
        //     notes/trip.md
        //     notes/link.png -> ../../secret.png
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.png");
        std::fs::write(&secret, sample_png()).unwrap();
        let project = outside.path().join("project");
        std::fs::create_dir_all(project.join("notes")).unwrap();
        let document = project.join("notes/trip.md");
        std::fs::write(&document, "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret, project.join("notes/link.png")).unwrap();

        let markdown = format!(
            "![]({abs})\n\n![](../../secret.png)\n\n![](..%2F..%2Fsecret.png)\n\n![](/../secret.png)\n\n![](link.png)\n\n![](file://{abs})",
            abs = secret.display()
        );
        let pdf = pdf_for(&markdown, Some(&project), Some(&document))
            .await
            .expect("an image outside the document folders must not fail the export");

        assert_eq!(&pdf[0..5], b"%PDF-");
        assert!(!has_embedded_image(&pdf), "a file outside the project was read into the PDF");

        // With nothing to resolve against, nothing is read at all.
        let pdf = pdf_for(&format!("![]({})", secret.display()), None, None).await.unwrap();
        assert!(!has_embedded_image(&pdf));
    }

    #[tokio::test]
    async fn pdf_export_embeds_a_drawing_sidecar_and_survives_a_missing_one() {
        let (project, document) = project_with_images(&[]);
        std::fs::create_dir_all(project.path().join(".notesage/drawings")).unwrap();
        std::fs::write(
            project.path().join(".notesage/drawings/sketch.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#ff0000"/></svg>"##,
        )
        .unwrap();

        // Drawing references are rooted at the project, with or without the slash.
        let with_sidecar = pdf_for(
            "![Sketch](/.notesage/drawings/sketch.excalidraw)\n\n![Sketch](.notesage/drawings/sketch.excalidraw)",
            Some(project.path()),
            Some(&document),
        )
        .await
        .expect("a drawing with its SVG sidecar must export");
        let without_sidecar = pdf_for(
            "![Sketch](/.notesage/drawings/gone.excalidraw)\n\n![Chart](/.notesage/charts/gone.json)",
            Some(project.path()),
            Some(&document),
        )
        .await
        .expect("a drawing whose SVG sidecar is missing must not fail the export");

        assert_eq!(&with_sidecar[0..5], b"%PDF-");
        assert_eq!(&without_sidecar[0..5], b"%PDF-");

        // A vector image leaves no marker to look for in the PDF, so ask the
        // loader what the converter is told for each of those references.
        let world = NotesageWorld::new(String::new());
        let mut images = PdfImageLoader::new(&world, project.path().to_str(), document.to_str());
        assert!(images.resolve("/.notesage/drawings/sketch.svg").is_some());
        assert!(images.resolve(".notesage/drawings/sketch.svg").is_some());
        assert_eq!(images.resolve("/.notesage/drawings/gone.svg"), None);
        assert_eq!(images.resolve("/.notesage/charts/gone.svg"), None);
    }

    #[test]
    fn pdf_image_loader_registers_each_image_once() {
        let (project, document) = project_with_images(&["notes/a.png"]);
        let world = NotesageWorld::new(String::new());
        let mut images = PdfImageLoader::new(
            &world,
            project.path().to_str(),
            document.to_str(),
        );

        let first = images.resolve("a.png").expect("the image loads");
        assert_eq!(images.resolve("a.png"), Some(first.clone()));
        assert_eq!(images.resolve("missing.png"), None);
        assert_eq!(images.resolve("https://example.com/a.png"), None);

        // The generated name is what the Typst source refers to.
        world.set_main_source(format!("#image(\"{}\")", first));
        assert!(world.compile().is_ok());
    }

    #[tokio::test]
    async fn pdf_export_keeps_text_right_after_an_image_as_text() {
        let (project, document) = project_with_images(&["notes/photo.png"]);

        for tail in ["[note]", "(Figure 1)", ".method", ";", "", " plain", "[a](b)"] {
            let markdown = format!("Before ![a](photo.png){tail}\n\n![](photo.png){tail}\n\nAfter.");
            let pdf = pdf_for(&markdown, Some(project.path()), Some(&document))
                .await
                .unwrap_or_else(|e| panic!("{markdown:?} failed: {e}"));
            assert!(has_embedded_image(&pdf), "{markdown:?} lost its image");
        }
    }

    #[tokio::test]
    async fn pdf_export_embeds_an_image_whose_name_has_parentheses_and_spaces() {
        let (project, document) = project_with_images(&["notes/photo (1) copy.png", "notes/x.png"]);

        for markdown in [
            "![a](photo (1) copy.png)",
            "![a]( x.png )",
            "![a](x.png (a title))",
            "![a](x.png \"a title\")",
        ] {
            let pdf = pdf_for(markdown, Some(project.path()), Some(&document))
                .await
                .unwrap_or_else(|e| panic!("{markdown} failed: {e}"));
            assert!(has_embedded_image(&pdf), "{markdown} was not embedded");
        }
    }

    #[test]
    fn pdf_image_loader_reads_a_file_once_however_it_is_spelled() {
        let (project, document) = project_with_images(&["notes/a.png"]);
        let world = NotesageWorld::new(String::new());
        let mut images = PdfImageLoader::new(&world, project.path().to_str(), document.to_str());

        let first = images.resolve("a.png").expect("the image loads");
        for spelling in ["./a.png", ".//a.png", "../notes/a.png", "notes/a.png", "/notes/a.png"] {
            assert_eq!(images.resolve(spelling).as_ref(), Some(&first), "{spelling} was loaded again");
        }
    }

    #[test]
    fn pdf_image_loader_ignores_a_root_that_would_expose_the_home_folder() {
        // home/                 <- stands in for the user's home folder
        //   private.png
        //   loose.md            <- a document saved directly in it
        //   project/notes/trip.md
        //   project/in-project.png
        let home = tempfile::tempdir().unwrap();
        let home_dir = home.path().canonicalize().unwrap();
        std::fs::write(home_dir.join("private.png"), sample_png()).unwrap();
        std::fs::write(home_dir.join("loose.md"), "").unwrap();
        std::fs::create_dir_all(home_dir.join("project/notes")).unwrap();
        std::fs::write(home_dir.join("project/in-project.png"), sample_png()).unwrap();
        let private = home_dir.join("private.png");
        let world = NotesageWorld::new(String::new());
        let loader = |project_root: Option<&std::path::Path>, document: &std::path::Path| {
            PdfImageLoader::with_home(
                &world,
                project_root.and_then(|p| p.to_str()),
                document.to_str(),
                Some(&home_dir),
            )
        };

        // A document directly in the home folder: its folder is not a root.
        let mut images = loader(None, &home_dir.join("loose.md"));
        assert_eq!(images.resolve("private.png"), None);
        assert_eq!(images.resolve(private.to_str().unwrap()), None);
        // ...unless a project root covers the image.
        let mut images = loader(Some(&home_dir.join("project")), &home_dir.join("loose.md"));
        assert!(images.resolve("project/in-project.png").is_none(), "only the project root resolves");
        assert!(images.resolve("in-project.png").is_some());
        assert_eq!(images.resolve("private.png"), None);

        // The home folder, an ancestor of it, or `/` as the project root.
        let document = home_dir.join("project/notes/trip.md");
        for root in [home_dir.as_path(), home_dir.parent().unwrap(), std::path::Path::new("/")] {
            let mut images = loader(Some(root), &document);
            assert_eq!(images.resolve(private.to_str().unwrap()), None, "root {root:?} was accepted");
            assert_eq!(images.resolve("../../private.png"), None, "root {root:?} was accepted");
        }

        // A folder inside the home folder is an ordinary root.
        let mut images = loader(Some(&home_dir.join("project")), &document);
        assert!(images.resolve("../in-project.png").is_some());
        assert!(images.resolve("/in-project.png").is_some());
    }

    #[test]
    fn image_root_must_not_be_the_filesystem_root_or_contain_home() {
        use std::path::Path;
        let home = Some(Path::new("/Users/me"));
        assert!(!is_usable_image_root(Path::new("/"), home));
        assert!(!is_usable_image_root(Path::new("/Users"), home));
        assert!(!is_usable_image_root(Path::new("/Users/me"), home));
        assert!(is_usable_image_root(Path::new("/Users/me/Documents"), home));
        assert!(is_usable_image_root(Path::new("/Users/meadow"), home));
        assert!(is_usable_image_root(Path::new("/Volumes/USB/notes"), home));
        // Without a known home folder only `/` can be ruled out.
        assert!(!is_usable_image_root(Path::new("/"), None));
        assert!(is_usable_image_root(Path::new("/srv/notes"), None));
    }
}
