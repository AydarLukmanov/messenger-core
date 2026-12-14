// Entry point of the core build: the messenger without plugins. A build with plugins is the same three
// lines plus an import per plugin (README.md, "Builds with plugins").
package main

import "messenger/app"

func main() { app.Main() }
