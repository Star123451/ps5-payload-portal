PS5_PAYLOAD_SDK ?= $(HOME)/.local/opt/ps5-payload-sdk
include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk

SIZE_small := 65536
SIZE_large := 22020096

all: build/probe-small.elf build/probe-large.elf build/icon.elf build/saver.elf ../public/catalog.json

build/%.blob: gen-blob.ts
	mkdir -p build
	bun gen-blob.ts $@ $(SIZE_$*)

build/probe-%.elf: probe.c build/%.blob
	$(CC) -Wall -Werror -O2 -DBLOB_FILE=build/$*.blob -o $@ probe.c

build/icon0.png: icon/icon0.svg
	mkdir -p build
	rsvg-convert -o $@ $<

build/icon.elf: icon.c icon/param.json build/icon0.png
	# Library order follows the SDK's install_app sample.
	$(CC) -std=c23 -Wall -Werror -O2 -o $@ icon.c -Wl,--no-as-needed -lSceIpmi -lSceAppInstUtil -lSceUserService -lSceSystemService

build/saver.elf: saver.c sha256.h
	mkdir -p build
	$(CC) -std=c23 -Wall -Werror -O2 -o $@ saver.c -lSceNet -lSceSsl -lSceHttp

../public/catalog.json: gen-catalog.ts build/probe-small.elf build/probe-large.elf
	bun gen-catalog.ts $@ build/probe-small.elf build/probe-large.elf

clean:
	rm -rf build

.PHONY: all clean
.SECONDARY:
