// Email HTML sanitizer for the email view of any email network (network.Emailer).
package web

import (
	"bytes"
	"fmt"
	"html"
	"net/url"
	"regexp"
	"strings"

	xhtml "golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// Showing emails as their sender designed them. Email HTML is hostile input, so it is shown
// behind three layers (see emailHTML in email.go):
//  1. SanitizeEmail keeps only an allowlist of tags/attributes (no scripts, forms, frames, event handlers);
//  2. the page is served with a CSP that forbids all scripts and every remote load except images
//     the user asked for;
//  3. the browser shows it in a sandboxed iframe without allow-scripts.
// Remote images stay off until the user clicks "Show images": they are how senders track opens.

// Tags removed together with their content.
var emailDrop = map[atom.Atom]bool{
	atom.Script: true, atom.Noscript: true, atom.Iframe: true, atom.Frame: true, atom.Frameset: true,
	atom.Object: true, atom.Embed: true, atom.Applet: true, atom.Svg: true, atom.Math: true,
	atom.Template: true, atom.Title: true, atom.Meta: true, atom.Link: true, atom.Base: true,
	atom.Audio: true, atom.Video: true, atom.Source: true, atom.Track: true, atom.Canvas: true,
	atom.Input: true, atom.Button: true, atom.Select: true, atom.Textarea: true, atom.Option: true,
	atom.Dialog: true, atom.Param: true,
}

// Tags kept; any other tag is replaced by its content.
var emailKeep = map[atom.Atom]bool{
	atom.Html: true, atom.Head: true, atom.Body: true, atom.Style: true,
	atom.A: true, atom.Abbr: true, atom.Address: true, atom.B: true, atom.Bdi: true, atom.Bdo: true,
	atom.Big: true, atom.Blockquote: true, atom.Br: true, atom.Caption: true, atom.Center: true,
	atom.Cite: true, atom.Code: true, atom.Col: true, atom.Colgroup: true, atom.Dd: true, atom.Del: true,
	atom.Details: true, atom.Dfn: true, atom.Div: true, atom.Dl: true, atom.Dt: true, atom.Em: true,
	atom.Figcaption: true, atom.Figure: true, atom.Font: true, atom.Footer: true, atom.H1: true,
	atom.H2: true, atom.H3: true, atom.H4: true, atom.H5: true, atom.H6: true, atom.Header: true,
	atom.Hr: true, atom.I: true, atom.Img: true, atom.Ins: true, atom.Kbd: true, atom.Li: true,
	atom.Main: true, atom.Mark: true, atom.Nav: true, atom.Ol: true, atom.P: true, atom.Pre: true, atom.Q: true, atom.S: true, atom.Samp: true, atom.Section: true, atom.Article: true,
	atom.Aside: true, atom.Small: true, atom.Span: true, atom.Strike: true, atom.Strong: true,
	atom.Sub: true, atom.Summary: true, atom.Sup: true, atom.Table: true, atom.Tbody: true, atom.Td: true,
	atom.Tfoot: true, atom.Th: true, atom.Thead: true, atom.Time: true, atom.Tr: true, atom.Tt: true,
	atom.U: true, atom.Ul: true, atom.Var: true, atom.Wbr: true,
}

// Attributes kept on any kept tag (URLs are handled separately).
var emailAttrs = map[string]bool{
	"style": true, "class": true, "id": true, "align": true, "valign": true, "width": true, "height": true,
	"bgcolor": true, "color": true, "border": true, "cellpadding": true, "cellspacing": true,
	"colspan": true, "rowspan": true, "dir": true, "lang": true, "title": true, "alt": true, "face": true,
	"size": true, "start": true, "type": true, "nowrap": true, "hspace": true, "vspace": true,
	"span": true, "headers": true, "scope": true, "summary": true, "datetime": true, "open": true,
	"role": true, "frame": true, "rules": true, "clear": true, "abbr": true, "reversed": true, "value": true,
	"name": true,
}

var (
	reCSSURL    = regexp.MustCompile(`(?i)url\s*\(\s*(?:'[^']*'|"[^"]*"|[^)]*)\)`)
	reDataImage = regexp.MustCompile(`(?i)^data:image/(png|gif|jpe?g|webp|bmp);base64,[a-z0-9+/=\s]+$`)
	reLink      = regexp.MustCompile(`https?://[^\s<>"']+[^\s<>"'.,;:!?)\]]`)
)

// cleanCSS removes url(...) values that could hit same-origin endpoints (e.g. /api/linkpreview) or
// remote trackers when remote=false. data:image/... URLs are always kept; http(s)/protocol-relative
// URLs are kept only when remote=true (and counted as blocked otherwise).
func cleanCSS(s string, remote bool) (string, int) {
	blocked := 0
	out := reCSSURL.ReplaceAllStringFunc(s, func(m string) string {
		i := strings.IndexByte(m, '(')
		if i < 0 || !strings.HasSuffix(m, ")") {
			return "none"
		}
		inner := strings.TrimSpace(m[i+1 : len(m)-1])
		inner = strings.Trim(inner, `"' `)
		if reDataImage.MatchString(inner) {
			return m
		}
		low := strings.ToLower(inner)
		if strings.HasPrefix(low, "https://") || strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "//") {
			if remote {
				return m
			}
			blocked++
			return "none"
		}
		return "none"
	})
	return out, blocked
}

// imageURL decides what an image URL in an email becomes; ok=false drops it.
func imageURL(v string, cidURL func(string) string, remote bool) (out string, ok, blocked bool) {
	v = strings.TrimSpace(v)
	low := strings.ToLower(v)
	switch {
	case strings.HasPrefix(low, "cid:"):
		cid, err := url.PathUnescape(v[4:])
		if err != nil {
			cid = v[4:]
		}
		return cidURL(strings.Trim(cid, "<> ")), true, false
	case reDataImage.MatchString(v):
		return v, true, false
	case strings.HasPrefix(low, "https://"), strings.HasPrefix(low, "http://"), strings.HasPrefix(low, "//"):
		if remote {
			return v, true, false
		}
		return "", false, true
	}
	return "", false, false
}

func linkURL(v string) (string, bool) {
	v = strings.TrimSpace(v)
	u, err := url.Parse(v)
	if err != nil {
		return "", false
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "mailto", "tel":
		return u.String(), true
	}
	return "", false
}

// SanitizeEmail turns untrusted email HTML into a safe standalone page. cidURL maps a
// Content-ID to the URL serving that embedded image; remote=false leaves out remote images
// and reports how many were left out.
func sanitizeEmail(src string, cidURL func(string) string, remote bool) (string, int) {
	doc, err := xhtml.Parse(strings.NewReader(src))
	if err != nil {
		return plainEmail(htmlToText(src)), 0
	}
	blocked := 0
	var clean func(n *xhtml.Node)
	clean = func(n *xhtml.Node) {
		for c := n.FirstChild; c != nil; {
			next := c.NextSibling
			switch c.Type {
			case xhtml.CommentNode, xhtml.DoctypeNode:
				n.RemoveChild(c)
			case xhtml.ElementNode:
				switch {
				case emailDrop[c.DataAtom] || c.Namespace != "":
					n.RemoveChild(c)
				case !emailKeep[c.DataAtom]: // unknown tag: keep its content only
					clean(c)
					for gc := c.FirstChild; gc != nil; gc = c.FirstChild {
						c.RemoveChild(gc)
						n.InsertBefore(gc, c)
					}
					n.RemoveChild(c)
				default:
					blocked += cleanAttrs(c, cidURL, remote)
					if c.DataAtom == atom.Style {
						for t := c.FirstChild; t != nil; t = t.NextSibling {
							var n int
							t.Data, n = cleanCSS(t.Data, remote)
							blocked += n
						}
					} else {
						clean(c)
					}
				}
			}
			c = next
		}
	}
	clean(doc)
	var buf bytes.Buffer
	if err := xhtml.Render(&buf, doc); err != nil {
		return plainEmail(htmlToText(src)), 0
	}
	return emailPage(buf.String(), blocked), blocked
}

func cleanAttrs(n *xhtml.Node, cidURL func(string) string, remote bool) int {
	blocked := 0
	attrs := n.Attr[:0]
	for _, a := range n.Attr {
		k := strings.ToLower(a.Key)
		if a.Namespace != "" {
			continue
		}
		switch {
		case k == "href" && n.DataAtom == atom.A:
			if v, ok := linkURL(a.Val); ok {
				attrs = append(attrs, xhtml.Attribute{Key: "href", Val: v})
			}
		case (k == "src" && n.DataAtom == atom.Img) || k == "background":
			v, ok, bl := imageURL(a.Val, cidURL, remote)
			if bl {
				blocked++
			}
			if ok {
				attrs = append(attrs, xhtml.Attribute{Key: k, Val: v})
			}
		case k == "style":
			val, n := cleanCSS(a.Val, remote)
			blocked += n
			attrs = append(attrs, xhtml.Attribute{Key: a.Key, Val: val})
		case emailAttrs[k]:
			attrs = append(attrs, a)
		}
	}
	n.Attr = attrs
	if n.DataAtom == atom.A {
		n.Attr = append(n.Attr, xhtml.Attribute{Key: "target", Val: "_blank"}, xhtml.Attribute{Key: "rel", Val: "noopener noreferrer"})
	}
	return blocked
}

const emailCSS = `html{background:#fff}body{margin:0;padding:12px;color:#222;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre.plain{white-space:pre-wrap;font:inherit;margin:0}`

// emailPage puts the cleaned body into a page with base styles and the blocked-image count
// (read by the web UI, which can see into the frame).
func emailPage(doc string, blocked int) string {
	head := fmt.Sprintf(`<meta charset="utf-8"><meta name="blocked-images" content="%d"><style>%s</style>`, blocked, emailCSS)
	if i := strings.Index(doc, "<head>"); i >= 0 {
		return "<!DOCTYPE html>" + doc[:i+6] + head + doc[i+6:]
	}
	return "<!DOCTYPE html><html><head>" + head + "</head><body>" + doc + "</body></html>"
}

// PlainEmail shows a text-only email, with its links clickable.
func plainEmail(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	var b strings.Builder
	last := 0
	for _, loc := range reLink.FindAllStringIndex(text, -1) {
		b.WriteString(html.EscapeString(text[last:loc[0]]))
		u := text[loc[0]:loc[1]]
		fmt.Fprintf(&b, `<a href="%s" target="_blank" rel="noopener noreferrer">%s</a>`, html.EscapeString(u), html.EscapeString(u))
		last = loc[1]
	}
	b.WriteString(html.EscapeString(text[last:]))
	return emailPage(`<html><head></head><body><pre class="plain">`+b.String()+`</pre></body></html>`, 0)
}

var (
	reTxtDrop    = regexp.MustCompile(`(?is)<(script|style|head|title)[^>]*>.*?</(script|style|head|title)>`)
	reTxtBreak   = regexp.MustCompile(`(?i)<br\s*/?>|</(p|div|tr|li|h[1-6]|table|blockquote)>`)
	reTxtTag     = regexp.MustCompile(`(?s)<[^>]*>`)
	reTxtGmQuote = regexp.MustCompile(`(?is)<div class="gmail_quote.*`)
	reTxtSpaces  = regexp.MustCompile(`[ \t\x{a0}]+`)
)

// htmlToText is the plain text of an email's HTML (quoted earlier emails dropped).
func htmlToText(s string) string {
	s = reTxtGmQuote.ReplaceAllString(s, "")
	s = reTxtDrop.ReplaceAllString(s, "")
	s = reTxtBreak.ReplaceAllString(s, "\n")
	s = reTxtTag.ReplaceAllString(s, "")
	s = html.UnescapeString(s)
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		lines[i] = strings.TrimSpace(reTxtSpaces.ReplaceAllString(l, " "))
	}
	return strings.Join(lines, "\n")
}
