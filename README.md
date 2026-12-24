# Payload Portal

Browse PS5 homebrew payloads and run or save them from the console's own browser. No second device needed.

**[portal.mart.fyi](http://portal.mart.fyi)**

![kstuff-ng open in Payload Portal, with firmware reports and its woven checksum pattern](docs/portal.png)

This is an early preview.

## Use it

You need a jailbroken PS5 with [elfldr](https://github.com/ps5-payload-dev/elfldr) 0.25 or newer listening on port 9021. Many jailbreaks start it for you.

1. Run your jailbreak.
2. Open `http://portal.mart.fyi` in the PS5's browser.
3. Choose a payload, then **Run**.

The first visit on a console opens a short guide. It explains what the loader and payloads are, offers a small starter set to run, shows the controls and offers a home screen icon, which appears in the Media tab. You can skip it and open it again from the loader status.

Adding the icon also puts a signed copy of the portal on your console, so use the icon from then on. You have to run the jailbreak again after each restart, but the icon and your saved payloads stay.

**Run** starts a payload once. **Save** also keeps a copy on the console, in `/data/payload-portal`, after checking its SHA-256. Saved payloads don't start by themselves.

On a phone or PC, the portal can send payloads to a PS5 on the same network. Chrome and Edge ask for permission to reach it, and other browsers open each launch in a new tab.

## Firmware reports

- **Verified:** a report with a link, reviewed by the maintainer. It counts only for the payload version it names.
- **Community:** votes from people who ran the payload from the portal. They show once enough different networks have voted, and never turn into Verified by themselves.
- **Untested:** nobody has reported on this version and firmware yet. It may still work.

To report in more detail, [open an issue](https://github.com/mja00/ps5-payload-portal/issues) with the payload and its version, your firmware, your console model, and what happened.

## Add a payload

Create `payloads/<id>.json`:

```json
{
  "id": "ftpsrv",
  "name": "FTP Server",
  "description": "FTP access to the console on port 2121.",
  "category": "networking",
  "source": "https://github.com/ps5-payload-dev/ftpsrv",
  "license": "GPL-3.0",
  "asset": "ftpsrv-ps5\\.elf",
  "release": null,
  "firmware": []
}
```

`category` is `files`, `games`, `networking`, `system` or `utilities`. `asset` is a regular expression that must match exactly one file in the GitHub release. Optional fields are `args`, `webPort` for payloads with their own web page, `notes`, and `rolling` for a release that is replaced under the same tag.

Then pin the current release and check the result:

```sh
bun tools/catalog.ts pin ftpsrv
bun tools/catalog.ts check
```

Commit your file together with the updated `catalog.json`, and open a pull request.

Files are hosted on the portal only if their license allows it. Otherwise the console downloads them from the project's own release page.

To take a payload off the site for a while, add `"hidden"` with the reason to its file and run `bun tools/catalog.ts compile`. At most 3 payloads can leave at once, which guards against mistakes.

### Updates

New payloads are reviewed. New versions of a listed payload are published automatically once they are a day old, which leaves time for a bad release to be noticed and pulled. Payloads made by the portal's maintainer don't wait.

If an older version is verified to work, it stays the default until a report verifies the new one. The new version can be run from the payload's details.

The maintainer can block a version at any time. It then leaves the list and stops downloading right away. Copies already saved on a console stay there, but the signed copy of the portal refuses to run them.

An update is held back if the license changes, the file size changes a lot, or a release is replaced without a new version. To approve one, or to publish an update without the wait:

```sh
bun tools/catalog.ts pin --accept <id>
```

## Safety

Payloads run with full access to your console. The portal checks that a file is the one its developer published, not that the file is harmless. Only run what you trust.

### The signed copy

elfldr doesn't check who it downloads from, so whoever controls your DNS server or internet connection could swap a payload on the way. The icon protects against that. It opens the portal from your console's own disk, and that copy only accepts pages, updates and payloads listed in a release signed with the portal's key. It refuses changed files, older releases and blocked versions.

It can't protect against everything:

- **The first setup.** Until you've added the icon, the page comes over plain HTTP and nothing on the console can check it yet. Do this on a network you trust.
- **Other devices on your network.** While elfldr runs, any of them can send your PS5 a payload directly. Don't run it on shared Wi-Fi.
- **Phones and PCs.** Payloads sent from another device are downloaded by elfldr itself, so they aren't checked against the signed release.

The signing key is only available to this repository's `main` branch on GitHub. The portal's server can't sign anything.

## Privacy

The site keeps daily totals of visits, launches, saves and icon installs, by firmware, payload, result and screen size. It doesn't store IP addresses, console IDs, tracking IDs or payload output with them. Browsers that send Global Privacy Control or Do Not Track aren't counted.

Votes are stored with a keyed hash of the network address, so each network gets one vote per payload version and firmware.

## Development

You need [Bun](https://bun.sh). There are no packages to install.

```sh
bun tools/catalog.ts build dist   # download and verify the payloads
bun tools/dev.ts                  # http://127.0.0.1:8787, with a simulated loader
bun test web worker admin tools
```

Use a user agent containing `PlayStation 5/14.00` to see the console version. `bun tools/dev.ts --help` lists options for sample reports, a missing loader, slow output and more.

| Path | Contents |
|---|---|
| `web/` | The site, in TypeScript without a framework |
| `worker/` | Cloudflare Worker: files, catalog, votes and metrics |
| `admin/` | Admin Worker, behind Cloudflare Access |
| `payloads/` | One file per payload |
| `catalog.json` | Generated from `payloads/`, and read by the live site |
| `tools/` | Catalog tool, site build, development server and mock loader |
| `helpers/` | PS5 programs: the signed copy's server, the saver and the icon installer |

The helpers need the [PS5 payload SDK](https://github.com/ps5-payload-dev/sdk):

```sh
make -C helpers PS5_PAYLOAD_SDK=/opt/ps5-payload-sdk
```

`helpers/bin` is committed, because consoles only accept helpers that match the signed release. Every push to `main` signs a new release if anything in it changed, and publishes it on the `signed` branch.

### Deploys

Every push to `main` runs the tests, then deploys the portal and the admin site, uploads the helpers from `helpers/bin`, and checks that the live site serves that commit. Changes to the database have to work with `CREATE ... IF NOT EXISTS`, because the schema files run on every deploy.

### Previews

Pull requests from branches in this repository get a preview at `http://pr-<number>.preview.mart.fyi`, linked in a comment. It works in the PS5's browser. Previews share one test database and bucket, apart from the live site, and are deleted when the pull request closes. Pull requests from forks get no preview.

## Credits

Built on [elfldr](https://github.com/ps5-payload-dev/elfldr) and the PS5 payload SDK by John Törnblom and contributors. The payloads belong to their own developers, and each one links to its source.

Not affiliated with Sony Interactive Entertainment.

## License

[GPL-3.0](LICENSE). Payloads keep their own licenses. [Monocypher](https://monocypher.org) in `helpers/monocypher` is BSD-2-Clause or CC0-1.0.
