PS5_PAYLOAD_SDK ?= $(HOME)/.local/opt/ps5-payload-sdk
include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk

all: build/icon.elf build/saver.elf

build/icon0.png: icon/icon0.svg
	mkdir -p build
	rsvg-convert -o $@ $<

build/icon.elf: icon.c icon/param.json build/icon0.png
	# Library order follows the SDK's install_app sample.
	$(CC) -std=c23 -Wall -Werror -O2 -o $@ icon.c -Wl,--no-as-needed -lSceIpmi -lSceAppInstUtil -lSceUserService -lSceSystemService

build/saver.elf: saver.c sha256.h
	mkdir -p build
	$(CC) -std=c23 -Wall -Werror -O2 -o $@ saver.c -lSceNet -lSceSsl -lSceHttp

clean:
	rm -rf build

.PHONY: all clean
