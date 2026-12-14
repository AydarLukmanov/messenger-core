// Upload progress reporting passed through context from HTTP handlers to network clients (Telegram).
package network

import "context"

// UploadProgressFunc receives cumulative uploaded bytes and total bytes (total <= 0 when unknown).
type UploadProgressFunc func(uploaded, total int64)

type uploadProgressKey struct{}

// WithUploadProgress attaches an upload progress callback to ctx.
func WithUploadProgress(ctx context.Context, fn UploadProgressFunc) context.Context {
	if fn == nil {
		return ctx
	}
	return context.WithValue(ctx, uploadProgressKey{}, fn)
}

// UploadProgressFrom returns the upload progress callback attached to ctx, or nil.
func UploadProgressFrom(ctx context.Context) UploadProgressFunc {
	fn, _ := ctx.Value(uploadProgressKey{}).(UploadProgressFunc)
	return fn
}
