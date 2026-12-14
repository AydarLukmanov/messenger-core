// Sticker pickers (Telegram, Zalo): the core serves the picker's routes (web/media.go) for any network
// that implements StickerSource; the list items are the network's own JSON (web/src/composer/stickers.tsx).
package network

import (
	"context"
	"encoding/json"
	"io"

	"messenger/store"
)

// StickerSource is a network with stickers.
type StickerSource interface {
	// StickerList lists stickers for the picker: q searches, cat lists a pack, neither gives recently used ones.
	StickerList(ctx context.Context, chatID, q, cat string) (any, error)
	// StickerCache names the media cache folder of the stickers' pictures ("tg-sticker").
	StickerCache() string
	// StickerPicture writes a sticker's picture; ErrBadSticker for an ID the network doesn't use.
	StickerPicture(ctx context.Context, id string, w io.Writer) error
	// StickerDetails tells more about a sticker (?info), nil when the network has nothing more.
	StickerDetails(ctx context.Context, id string) (any, error)
	// SendStickerJSON sends the sticker the picker chose (its JSON request body).
	SendStickerJSON(ctx context.Context, chatID string, req json.RawMessage) (store.Message, error)
}

// ErrBadSticker: not a sticker ID of this network.
var ErrBadSticker = errorString("bad sticker id")

type errorString string

func (e errorString) Error() string { return string(e) }
