PS5_PAYLOAD_SDK ?= $(HOME)/.local/opt/ps5-payload-sdk
include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk

# bin/ is committed. Consoles only accept portal.elf and icon.elf when they match the signed release, and deploys upload all three.
all: bin/icon.elf bin/portal.elf bin/saver.elf

build/icon0.png: icon/icon0.svg
	mkdir -p build
	rsvg-convert -o $@ $<

bin/icon.elf: icon.c icon/param.json build/icon0.png
	mkdir -p bin
	# Library order follows the SDK's install_app sample.
	$(CC) -std=c23 -Wall -Werror -O2 -Wl,--build-id=none -o $@ icon.c -Wl,--no-as-needed -lSceIpmi -lSceAppInstUtil -lSceUserService -lSceSystemService

bin/saver.elf: saver.c files.c files.h sha256.h
	mkdir -p bin
	$(CC) -std=c23 -Wall -Werror -O2 -Wl,--build-id=none -o $@ saver.c files.c -lSceNet -lSceSsl -lSceHttp

CRYPTO := monocypher/monocypher.c monocypher/monocypher-ed25519.c
bin/portal.elf: portal.c release.c release.h release_key.h files.c files.h sha256.h ok.png $(CRYPTO)
	mkdir -p bin
	$(CC) -std=c23 -Wall -Werror -O2 -Wl,--build-id=none -o $@ portal.c release.c files.c $(CRYPTO) -lSceNet -lSceSsl -lSceHttp -lpthread

clean:
	rm -rf build

.PHONY: all clean
