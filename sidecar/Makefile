BIN      := omc-tsnet
DIST     := dist
TARGETS  := darwin/arm64 darwin/amd64 linux/amd64 linux/arm64
LDFLAGS  := -s -w

.PHONY: build test dist clean

build:
	go build -o $(BIN) .

test:
	go test ./...

dist:
	@mkdir -p $(DIST)
	@for t in $(TARGETS); do \
	  os=$${t%/*}; arch=$${t#*/}; \
	  echo "building $$os/$$arch"; \
	  CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -trimpath -ldflags '$(LDFLAGS)' \
	    -o $(DIST)/$(BIN)-$$os-$$arch . || exit 1; \
	done

clean:
	rm -rf $(DIST) $(BIN)
