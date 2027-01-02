[Kiroshi](https://wyrd.foo/docs/kiroshi) runs under [s6-overlay](https://github.com/just-containers/s6-overlay) as the `kiroshi` service, as the service user and with that user's environment. Set `overrideCommand` to `false` so that s6-overlay starts.

Run `kiroshi-update [version]` as the service user to change the version without a rebuild. A rebuild installs the `version` option again, `latest` by default. With the `agent` role, the Agent changes its version only while no plugin works on it, goes back by itself when the new one does not start, and can be updated from the Controller's **Servers** page. Installed versions, and a private [Node.js](https://nodejs.org) when the container's own is too old or has no working npm, live in `/opt/kiroshi` with the `agent` role and in `~/.local/share/kiroshi` otherwise. A mount over the latter or the whole home hides the version that the image installed, or keeps an older one selected; run `kiroshi-update` then.

The options are written to `/etc/kiroshi/config.yml`, Kiroshi's lowest configuration layer, so the user's `~/.config/kiroshi/config.yml` and `KIROSHI_*` variables override them, except the listening address and the origin when `dnsName` is set. Set those variables in `containerEnv`; the service does not see `remoteEnv`.

The Feature declares one mount: the volume `kiroshi-state-${devcontainerId}` at `/var/lib/kiroshi`. It holds the Agent's key and its own enrollment record, the signing key, pairings, and plugin state, so a rebuilt container stays the same Agent. An owner's approval is kept by the Controller: on this volume in combined mode, and on the shared Controller for an Agent-only container. A file named by `configFile` or `KIROSHI_CONFIG` replaces the Feature's settings, with the same exception, so keep its state under `/var/lib/kiroshi`: set `state: /var/lib/kiroshi`, and any `agent.state` or `KIROSHI_AGENT_STATE` to a directory under it.

With the [Caddy](https://caddyserver.com) Feature, `dnsName` serves a Controller or combined installation over HTTPS; leave `origin` out. The name must resolve, and Desktop's machine must trust Caddy's certificate. With the [Ansible](https://www.ansible.com) Feature, Kiroshi starts only after `ansible-setup` succeeds.

## Trademarks

Kiroshi is an unofficial build of the [T3 Code](https://github.com/pingdotgg/t3code) web app and is not affiliated with or endorsed by T3 Tools, Inc. All trademarks belong to their holders. The logo is Kiroshi's own mark, from [logo.svg](https://github.com/wyrd-company/kiroshi/blob/main/docs/user/assets/brand/logo.svg).
