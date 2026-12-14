package main

// msg file / msg files: get a message's attachment as a real file an agent can open, or its text.
// Files already viewed in the app are in the media cache (data/media); others are downloaded by the
// running messenger server (it holds the network sessions), asked with the token in data/cli-token.

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ledongthuc/pdf"
)

type FileOut struct {
	Ref    string   `json:"ref"`
	Path   string   `json:"path,omitempty"`
	Name   string   `json:"name"`
	Mime   string   `json:"mime,omitempty"`
	Kind   string   `json:"kind"` // photo, video, audio, voice, sticker, document
	Size   int64    `json:"size,omitempty"`
	Text   string   `json:"text,omitempty"`
	Pages  []string `json:"pages,omitempty"` // --pages: PNG per PDF page
	Error  string   `json:"error,omitempty"`
	cached bool
}

const maxTextChars = 200000

func cmdFile(o opts) error {
	if len(o.pos) == 0 {
		return errors.New("usage: msg file <ref>... [--text] [--out <dir>] [--no-download]")
	}
	var outs []*FileOut
	failed := 0
	for _, ref := range o.pos {
		f, err := getFile(ref, o)
		if err != nil {
			f = &FileOut{Ref: ref, Error: err.Error()}
			failed++
		}
		outs = append(outs, f)
	}
	if asJSON {
		if len(outs) == 1 {
			if err := printJSON(outs[0]); err != nil {
				return err
			}
		} else if err := printJSON(outs); err != nil {
			return err
		}
	} else {
		for i, f := range outs {
			if i > 0 {
				fmt.Println()
			}
			printFile(f, o.bools["text"])
		}
	}
	if failed > 0 {
		os.Exit(1)
	}
	return nil
}

func printFile(f *FileOut, withText bool) {
	if f.Error != "" {
		fmt.Fprintf(os.Stderr, "msg: %s: %s\n", f.Ref, f.Error)
		return
	}
	if withText {
		fmt.Printf("# %s  (%s, %s)  %s\n", f.Name, f.Mime, human(f.Size), f.Path)
		fmt.Println(f.Text)
		return
	}
	if len(f.Pages) > 0 {
		fmt.Printf("# %s: %d page picture(s), view them as images\n", f.Name, len(f.Pages))
		for _, p := range f.Pages {
			fmt.Println(p)
		}
		return
	}
	fmt.Println(f.Path)
	fmt.Printf("    %s, %s · %s\n", f.Mime, human(f.Size), f.Ref)
	if hint := readHint(f); hint != "" {
		fmt.Println("    " + hint)
	}
}

// readHint: how an agent reads this kind of file.
func readHint(f *FileOut) string {
	switch {
	case strings.HasPrefix(f.Mime, "image/") && f.Kind != "sticker":
		return "a picture: open the path with your file/image reading tool"
	case f.Mime == "application/pdf":
		r := shellQuote(f.Ref)
		return "PDF: msg file " + r + " --text (tables: --text --layout), or --pages for page pictures to view"
	case textKind(f.Path, f.Mime) != "":
		return "text: msg file " + shellQuote(f.Ref) + " --text"
	case strings.HasPrefix(f.Mime, "audio/") || strings.HasPrefix(f.Mime, "video/"):
		return "audio/video: no text (transcribe it with a speech tool if you have one)"
	}
	return ""
}

func getFile(ref string, o opts) (*FileOut, error) {
	chatID, id, err := parseRef(ref)
	if err != nil {
		return nil, err
	}
	var kind, mt, name string
	if err := db.QueryRow(`SELECT media, mime, file_name FROM messages WHERE chat_id = ? AND id = ?`, chatID, id).Scan(&kind, &mt, &name); err != nil {
		return nil, fmt.Errorf("no message %s in chat %s", id, chatID)
	}
	if kind == "" {
		return nil, errors.New("this message has no file")
	}
	f := &FileOut{Ref: ref, Kind: kind, Mime: mt}
	cache := filepath.Join(dataDir(), "media", cacheKey(chatID, id))
	if _, err := os.Stat(cache); err == nil {
		f.cached = true
	} else if o.bools["no-download"] {
		return nil, errors.New("not downloaded yet (drop --no-download to fetch it through the messenger server)")
	} else if err := serverDownload(chatID, id); err != nil {
		return nil, err
	}
	if f.Mime == "" || f.Mime == "application/octet-stream" {
		if b, err := readHead(cache, 512); err == nil {
			if sn := http.DetectContentType(b); sn != "application/octet-stream" {
				f.Mime, _, _ = strings.Cut(sn, ";")
			}
		}
	}
	f.Name = fileName(name, kind, id, f.Mime)
	dir := o.vals["out"]
	if dir == "" {
		sum := sha256.Sum256([]byte(ref))
		dir = filepath.Join(os.TempDir(), "msg-files", hex.EncodeToString(sum[:6]))
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	f.Path = filepath.Join(dir, f.Name)
	if f.Size, err = copyFile(cache, f.Path); err != nil {
		return nil, err
	}
	if o.bools["pages"] {
		if textKind(f.Path, f.Mime) != "pdf" {
			return nil, errors.New("--pages renders PDFs only")
		}
		if f.Pages, err = pdfPages(f.Path, filepath.Join(dir, strings.TrimSuffix(f.Name, filepath.Ext(f.Name))+"-pages"), o.num("max-pages", 20)); err != nil {
			return nil, err
		}
	}
	if o.bools["text"] {
		var t string
		var err error
		if o.bools["layout"] && textKind(f.Path, f.Mime) == "pdf" {
			t, err = pdfTextGo(f.Path)
		} else {
			t, err = extractText(f.Path, f.Mime)
		}
		if err != nil {
			return nil, fmt.Errorf("%s (the file is at %s)", err, f.Path)
		}
		if r := []rune(t); len(r) > maxTextChars {
			t = string(r[:maxTextChars]) + fmt.Sprintf("\n… (cut at %d characters; the whole file is %s)", maxTextChars, f.Path)
		}
		f.Text = t
	}
	return f, nil
}

// cacheKey must match Server.mediaPath (web_media.go).
func cacheKey(chatID, msgID string) string {
	sum := sha256.Sum256([]byte(chatID + "\x00" + msgID))
	return hex.EncodeToString(sum[:16])
}

func serverURL() string {
	if u := os.Getenv("MESSENGER_URL"); u != "" {
		return strings.TrimRight(u, "/")
	}
	return "http://127.0.0.1:8787"
}

// serverDownload asks the running messenger server to put the file into the media cache.
func serverDownload(chatID, id string) error {
	tok, err := os.ReadFile(filepath.Join(dataDir(), "cli-token"))
	if err != nil {
		return errors.New("not downloaded yet, and no data/cli-token: the messenger server creates it at startup (restart it after updating)")
	}
	u := serverURL() + "/api/cli/media?chat=" + url.QueryEscape(chatID) + "&id=" + url.QueryEscape(id)
	req, _ := http.NewRequest("GET", u, nil)
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	resp, err := (&http.Client{Timeout: 11 * time.Minute}).Do(req)
	if err != nil {
		if strings.Contains(err.Error(), "operation not permitted") {
			return fmt.Errorf("not downloaded yet, and this sandbox blocks the connection to the messenger server at %s; run msg with network access", serverURL())
		}
		return fmt.Errorf("not downloaded yet, and the messenger server isn't reachable at %s (it downloads files; is it running? MESSENGER_URL overrides): %v", serverURL(), err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	switch {
	case resp.StatusCode == http.StatusOK:
		return nil
	case resp.StatusCode == http.StatusUnauthorized:
		return errors.New("the messenger server refused data/cli-token (restart the server so it reads it)")
	case resp.StatusCode == http.StatusNotFound && strings.Contains(string(body), "404 page not found"):
		return errors.New("the messenger server is too old for msg file: rebuild and restart it")
	}
	return fmt.Errorf("download failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
}

var unsafeName = regexp.MustCompile(`[/\\:\x00-\x1f]`)

func fileName(name, kind, id, mt string) string {
	name = strings.TrimSpace(unsafeName.ReplaceAllString(filepath.Base(strings.ReplaceAll(name, "\\", "/")), "_"))
	if name == "." || name == ".." || name == "_" {
		name = ""
	}
	if name != "" && filepath.Ext(name) == "" {
		name += extFor(mt)
	}
	if name == "" {
		safeID := regexp.MustCompile(`[^A-Za-z0-9._-]+`).ReplaceAllString(id, "_")
		if len(safeID) > 40 {
			safeID = safeID[:40]
		}
		name = kind + "-" + safeID + extFor(mt)
	}
	if len(name) > 180 {
		ext := filepath.Ext(name)
		name = name[:180-len(ext)] + ext
	}
	return name
}

func extFor(mt string) string {
	known := map[string]string{"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif",
		"audio/ogg": ".ogg", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "video/mp4": ".mp4", "video/quicktime": ".mov",
		"video/webm": ".webm", "application/pdf": ".pdf", "text/plain": ".txt", "text/calendar": ".ics",
		"application/x-tgsticker": ".tgs"}
	if e, ok := known[mt]; ok {
		return e
	}
	if exts, _ := mime.ExtensionsByType(mt); len(exts) > 0 {
		return exts[0]
	}
	return ""
}

func readHead(p string, n int) ([]byte, error) {
	fh, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer fh.Close()
	b := make([]byte, n)
	k, err := io.ReadFull(fh, b)
	if k > 0 {
		return b[:k], nil
	}
	return nil, err
}

// copyFile copies src to dst unless dst already has the same size.
func copyFile(src, dst string) (int64, error) {
	st, err := os.Stat(src)
	if err != nil {
		return 0, err
	}
	if d, err := os.Stat(dst); err == nil && d.Size() == st.Size() {
		return st.Size(), nil
	}
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	tmp := dst + ".part"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(out, in)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return 0, err
	}
	return n, os.Rename(tmp, dst)
}

func human(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%d KB", n>>10)
	}
	return fmt.Sprintf("%d B", n)
}

// textKind: which extractor reads this file ("" when none).
func textKind(path, mt string) string {
	ext := strings.ToLower(filepath.Ext(path))
	switch {
	case mt == "application/pdf" || ext == ".pdf":
		return "pdf"
	case ext == ".docx", ext == ".xlsx", ext == ".pptx":
		return ext[1:]
	case ext == ".doc", ext == ".rtf", ext == ".odt", ext == ".html", ext == ".htm", ext == ".webarchive", ext == ".wordml":
		return "textutil"
	case strings.HasPrefix(mt, "text/"), mt == "application/json", mt == "application/xml", mt == "application/ics",
		ext == ".txt", ext == ".md", ext == ".csv", ext == ".tsv", ext == ".json", ext == ".xml", ext == ".ics", ext == ".log", ext == ".yaml", ext == ".yml":
		return "plain"
	}
	return ""
}

func extractText(path, mt string) (string, error) {
	switch textKind(path, mt) {
	case "plain":
		b, err := os.ReadFile(path)
		return string(b), err
	case "pdf":
		return pdfText(path)
	case "docx":
		return ooxmlText(path, func(n string) bool { return n == "word/document.xml" }, "p", "t")
	case "pptx":
		return ooxmlText(path, func(n string) bool { return strings.HasPrefix(n, "ppt/slides/slide") && strings.HasSuffix(n, ".xml") }, "p", "t")
	case "xlsx":
		return xlsxText(path)
	case "textutil":
		out, err := exec.Command("textutil", "-convert", "txt", "-stdout", path).Output()
		if err != nil {
			return "", fmt.Errorf("textutil (macOS) couldn't read it: %v", err)
		}
		return string(out), nil
	}
	return "", fmt.Errorf("no text extractor for %s files", mt)
}

// pdfKitJXA: macOS's PDFKit (via JavaScript for Automation) reads PDF text best: real glyph widths,
// words and reading order. The path comes in as an argument, never as code.
const pdfKitJXA = `ObjC.import('PDFKit');
function run(argv) {
  const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!d || d.isNil()) return '';
  const out = [];
  for (let i = 0; i < d.pageCount; i++) {
    out.push('--- page ' + (i + 1));
    out.push(ObjC.unwrap(d.pageAtIndex(i).string) || '');
  }
  return out.join('\n');
}`

// pdfPagesJXA renders the first argv[2] pages of a PDF to PNGs (long side 1600 px) in argv[1].
const pdfPagesJXA = `ObjC.import('PDFKit'); ObjC.import('AppKit');
function run(argv) {
  const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!d || d.isNil()) return '';
  const n = Math.min(d.pageCount, parseInt(argv[2]));
  const res = [];
  for (let i = 0; i < n; i++) {
    const p = d.pageAtIndex(i);
    const b = p.boundsForBox(0);
    const k = 1600 / Math.max(b.size.width, b.size.height);
    const img = p.thumbnailOfSizeForBox($.NSMakeSize(b.size.width * k, b.size.height * k), 0);
    const rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
    const png = rep.representationUsingTypeProperties(4, $());
    const out = argv[1] + '/page-' + (i + 1) + '.png';
    if (png.writeToFileAtomically(out, true)) res.push(out);
  }
  return res.join('\n');
}`

func pdfPages(path, dir string, max int) ([]string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	out, err := exec.Command("osascript", "-l", "JavaScript", "-e", pdfPagesJXA, path, dir, strconv.Itoa(max)).Output()
	if err != nil {
		return nil, fmt.Errorf("couldn't render the pages (needs macOS PDFKit): %v", err)
	}
	pages := strings.Fields(strings.TrimSpace(string(out)))
	if len(pages) == 0 {
		return nil, errors.New("couldn't render the pages")
	}
	return pages, nil
}

func pdfText(path string) (string, error) {
	if out, err := exec.Command("osascript", "-l", "JavaScript", "-e", pdfKitJXA, path).Output(); err == nil {
		if s := string(out); hasText(s) {
			return s, nil
		}
	}
	return pdfTextGo(path)
}

// hasText: more than page markers and stray characters.
func hasText(s string) bool {
	n := 0
	for _, l := range strings.Split(s, "\n") {
		if !strings.HasPrefix(l, "--- page ") {
			n += len(strings.Fields(l))
		}
	}
	return n >= 5
}

func pdfTextGo(path string) (s string, err error) {
	defer func() { // the PDF parser panics on some malformed files
		if r := recover(); r != nil {
			err = fmt.Errorf("couldn't read this PDF's text: %v", r)
		}
	}()
	fh, r, err := pdf.Open(path)
	if err != nil {
		return "", fmt.Errorf("couldn't read this PDF: %v", err)
	}
	defer fh.Close()
	var b strings.Builder
	for i := 1; i <= r.NumPage(); i++ {
		p := r.Page(i)
		if p.V.IsNull() {
			continue
		}
		fmt.Fprintf(&b, "--- page %d\n", i)
		b.WriteString(pageText(p.Content().Text))
	}
	if !hasText(b.String()) {
		return "", errors.New("this PDF has no text layer (a scan?): open it as a document/picture instead")
	}
	return b.String(), nil
}

// pageText lays out a PDF page's glyphs as lines (top to bottom) of runs (left to right). Glyph
// widths are often unknown (0), so a run's end is estimated from its length: a small gap joins,
// a medium one is a space, a wide one is a column break (tab), which keeps tables readable.
func pageText(glyphs []pdf.Text) string {
	if len(glyphs) == 0 {
		return ""
	}
	type g struct {
		pdf.Text
		line int
		seq  int
	}
	gs := make([]g, len(glyphs))
	for i, t := range glyphs {
		gs[i] = g{Text: t, seq: i}
	}
	// lines: cluster the Y positions (PDF y grows upwards)
	ys := make([]float64, 0, len(gs))
	for _, x := range gs {
		ys = append(ys, x.Y)
	}
	sort.Sort(sort.Reverse(sort.Float64Slice(ys)))
	lineOf := map[float64]int{}
	n, prev := 0, ys[0]
	for _, y := range ys {
		if prev-y > 2.5 {
			n++
		}
		lineOf[y] = n
		prev = y
	}
	for i := range gs {
		gs[i].line = lineOf[gs[i].Y]
	}
	sort.SliceStable(gs, func(i, j int) bool {
		if gs[i].line != gs[j].line {
			return gs[i].line < gs[j].line
		}
		return gs[i].X < gs[j].X
	})
	var b, line strings.Builder
	flush := func() {
		if s := strings.TrimRight(line.String(), " \t"); strings.TrimSpace(s) != "" {
			b.WriteString(s + "\n")
		}
		line.Reset()
	}
	cur := -1
	var runX, lastX, estEnd float64
	var runLen int
	for _, x := range gs {
		fs := x.FontSize
		if fs <= 0 {
			fs = 10
		}
		cw := fs * 0.5 // typical glyph width
		if x.W > 0 {
			cw = x.W
		}
		if x.line != cur {
			flush()
			cur, runX, lastX, runLen = x.line, x.X, x.X, 0
		} else if x.X != runX && x.X != lastX {
			gap := x.X - estEnd
			switch {
			case gap > fs*1.5:
				line.WriteString("\t")
			case gap > fs*0.25 && !strings.HasSuffix(line.String(), " "):
				line.WriteString(" ")
			}
			if gap > fs*0.25 || x.X < lastX {
				runX, runLen = x.X, 0
			}
		}
		line.WriteString(x.S)
		runLen++
		lastX = x.X
		if x.X == runX {
			estEnd = runX + float64(runLen)*cw // glyphs drawn as one run from runX
		} else {
			estEnd = x.X + cw // glyphs placed one by one
		}
	}
	flush()
	return b.String()
}

const maxXMLBytes = 50 << 20 // guard against zip bombs in .docx/.pptx/.xlsx

// ooxmlText reads the text runs (<…:t>) of the matching parts of a .docx / .pptx, a line per paragraph.
func ooxmlText(path string, want func(string) bool, para, text string) (string, error) {
	z, err := zip.OpenReader(path)
	if err != nil {
		return "", err
	}
	defer z.Close()
	var parts []*zip.File
	for _, f := range z.File {
		if want(f.Name) {
			parts = append(parts, f)
		}
	}
	sort.Slice(parts, func(i, j int) bool { return natLess(parts[i].Name, parts[j].Name) })
	var b strings.Builder
	for _, f := range parts {
		if len(parts) > 1 {
			fmt.Fprintf(&b, "--- %s\n", strings.TrimSuffix(filepath.Base(f.Name), ".xml"))
		}
		rc, err := f.Open()
		if err != nil {
			return "", err
		}
		d := xml.NewDecoder(io.LimitReader(rc, maxXMLBytes))
		var line strings.Builder
		inText := false
		for {
			tok, err := d.Token()
			if err != nil {
				break
			}
			switch t := tok.(type) {
			case xml.StartElement:
				inText = t.Name.Local == text
				if t.Name.Local == "tab" {
					line.WriteString("\t")
				}
				if t.Name.Local == "br" {
					line.WriteString("\n")
				}
			case xml.EndElement:
				if t.Name.Local == text {
					inText = false
				}
				if t.Name.Local == para {
					if s := strings.TrimRight(line.String(), " "); s != "" {
						b.WriteString(s + "\n")
					}
					line.Reset()
				}
			case xml.CharData:
				if inText {
					line.Write(t)
				}
			}
		}
		rc.Close()
	}
	return b.String(), nil
}

var digits = regexp.MustCompile(`\d+`)

// natLess sorts slide2 before slide10.
func natLess(a, b string) bool {
	na, nb := digits.FindString(filepath.Base(a)), digits.FindString(filepath.Base(b))
	if na != "" && nb != "" && na != nb {
		x, _ := strconv.Atoi(na)
		y, _ := strconv.Atoi(nb)
		return x < y
	}
	return a < b
}

// xlsxText prints each sheet as tab-separated rows.
func xlsxText(path string) (string, error) {
	z, err := zip.OpenReader(path)
	if err != nil {
		return "", err
	}
	defer z.Close()
	files := map[string]*zip.File{}
	for _, f := range z.File {
		files[f.Name] = f
	}
	read := func(n string) []byte {
		f := files[n]
		if f == nil {
			return nil
		}
		rc, err := f.Open()
		if err != nil {
			return nil
		}
		defer rc.Close()
		b, _ := io.ReadAll(io.LimitReader(rc, maxXMLBytes))
		return b
	}
	// shared strings: each <si> is one string, maybe split into rich-text runs
	var shared []string
	if b := read("xl/sharedStrings.xml"); b != nil {
		d := xml.NewDecoder(bytes.NewReader(b))
		var cur strings.Builder
		in, inT := false, false
		for {
			tok, err := d.Token()
			if err != nil {
				break
			}
			switch t := tok.(type) {
			case xml.StartElement:
				if t.Name.Local == "si" {
					in = true
					cur.Reset()
				}
				inT = in && t.Name.Local == "t"
			case xml.EndElement:
				if t.Name.Local == "t" {
					inT = false
				}
				if t.Name.Local == "si" {
					shared = append(shared, cur.String())
					in = false
				}
			case xml.CharData:
				if inT {
					cur.Write(t)
				}
			}
		}
	}
	// sheet names in workbook order → their part files
	var wb struct {
		Sheets []struct {
			Name string `xml:"name,attr"`
			RID  string `xml:"http://schemas.openxmlformats.org/officeDocument/2006/relationships id,attr"`
		} `xml:"sheets>sheet"`
	}
	_ = xml.Unmarshal(read("xl/workbook.xml"), &wb)
	var rels struct {
		Rel []struct {
			ID     string `xml:"Id,attr"`
			Target string `xml:"Target,attr"`
		} `xml:"Relationship"`
	}
	_ = xml.Unmarshal(read("xl/_rels/workbook.xml.rels"), &rels)
	target := map[string]string{}
	for _, r := range rels.Rel {
		t := strings.TrimPrefix(r.Target, "/")
		if !strings.HasPrefix(t, "xl/") {
			t = "xl/" + t
		}
		target[r.ID] = t
	}
	var b strings.Builder
	for _, s := range wb.Sheets {
		fmt.Fprintf(&b, "## sheet: %s\n", s.Name)
		data := read(target[s.RID])
		if data == nil {
			continue
		}
		d := xml.NewDecoder(bytes.NewReader(data))
		var row []string
		var col int
		var typ, val string
		inV := false
		for {
			tok, err := d.Token()
			if err != nil {
				break
			}
			switch t := tok.(type) {
			case xml.StartElement:
				switch t.Name.Local {
				case "row":
					row = row[:0]
				case "c":
					typ, val, col = "", "", len(row)
					for _, a := range t.Attr {
						if a.Name.Local == "t" {
							typ = a.Value
						}
						if a.Name.Local == "r" {
							col = colIndex(a.Value)
						}
					}
				case "v", "t":
					inV = true
				}
			case xml.EndElement:
				switch t.Name.Local {
				case "v", "t":
					inV = false
				case "c":
					if typ == "s" {
						if i, err := strconv.Atoi(strings.TrimSpace(val)); err == nil && i >= 0 && i < len(shared) {
							val = shared[i]
						}
					} else if typ == "b" {
						val = map[string]string{"0": "FALSE", "1": "TRUE"}[val]
					}
					for len(row) <= col {
						row = append(row, "")
					}
					row[col] = strings.NewReplacer("\t", " ", "\n", " ", "\r", "").Replace(val)
				case "row":
					if strings.TrimSpace(strings.Join(row, "")) != "" {
						b.WriteString(strings.TrimRight(strings.Join(row, "\t"), "\t") + "\n")
					}
				}
			case xml.CharData:
				if inV {
					val += string(t)
				}
			}
		}
	}
	return b.String(), nil
}

// colIndex: "C12" → 2.
func colIndex(ref string) int {
	n := 0
	for _, r := range ref {
		if r < 'A' || r > 'Z' {
			break
		}
		n = n*26 + int(r-'A'+1)
	}
	return n - 1
}

// msg files: messages with attachments, newest first.
func cmdFiles(o opts) error {
	where, args := "media != ''", []any{}
	if len(o.pos) > 0 {
		c, err := findChat(strings.Join(o.pos, " "))
		if err != nil {
			return err
		}
		where += " AND chat_id = ?"
		args = append(args, c.ID)
	}
	if s, ok := o.vals["since"]; ok {
		ts, err := parseWhen(s)
		if err != nil {
			return err
		}
		where += " AND ts >= ?"
		args = append(args, ts)
	}
	typ := strings.ToLower(o.vals["type"])
	if typ != "sticker" {
		where += " AND media != 'sticker'"
	}
	rows, err := db.Query(`SELECT `+msgCols+` FROM messages WHERE `+where+` ORDER BY ts DESC, id DESC`, args...)
	if err != nil {
		return err
	}
	all, err := scanMsgs(rows)
	if err != nil {
		return err
	}
	from := strings.ToLower(o.vals["from"])
	limit := o.num("limit", 30)
	var out []*Msg
	for _, m := range all {
		c := chatByID[m.Chat]
		if o.vals["net"] != "" && (c == nil || !netMatch(c, o.vals["net"])) {
			continue
		}
		if from != "" && !strings.Contains(strings.ToLower(m.From), from) {
			continue
		}
		if typ != "" && !strings.Contains(strings.ToLower(m.File), typ) {
			continue
		}
		out = append(out, m)
		if len(out) >= limit {
			break
		}
	}
	if asJSON {
		return printJSON(out)
	}
	if len(out) == 0 {
		fmt.Println("(no files)")
	}
	for _, m := range out {
		head := m.Time + "  " + m.From
		if m.ChatName != "" && m.ChatName != m.From {
			head += "  in " + m.ChatName
		}
		fmt.Println(head)
		fmt.Println("    [file: " + m.File + "]")
		if t := short(m.Text, 120); t != "" && !strings.Contains(m.File, t) {
			fmt.Println("    " + t)
		}
		fmt.Println("    " + m.Ref)
	}
	if len(out) > 0 {
		fmt.Println("(get one: msg file <ref> → a path to open; add --text for its text)")
	}
	return nil
}
