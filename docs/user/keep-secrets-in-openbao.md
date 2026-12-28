---
title: Keep credentials in OpenBao
product: kiroshi
---

# Keep credentials in OpenBao

A plugin can call an outside service with a credential that a service owner enters for everyone, and Kiroshi lists the plugins of a GitHub organization with a token. Connect the Controller to OpenBao, and Kiroshi keeps each credential and token there. You can then replace or withdraw one in OpenBao, and OpenBao's audit log can show each use. HashiCorp Vault works the same way.

Without OpenBao, the Controller keeps each credential in a file in its state folder that only its own account can read.

## 1. Let Kiroshi write to OpenBao

Kiroshi writes to a KV version 2 mount. Create one, or use one you have. A plain `bao secrets enable kv` makes version 1, which Kiroshi does not write to.

```sh
bao secrets enable -path=kv -version=2 kv
```

Give Kiroshi a policy for the path it writes to and a login that has the policy. This example uses AppRole:

```sh
bao policy write kiroshi - <<'EOF'
path "kv/data/kiroshi/*" {
  capabilities = ["create", "update", "read"]
}
path "kv/delete/kiroshi/*" {
  capabilities = ["update"]
}
EOF
bao auth enable approle
bao write auth/approle/role/kiroshi token_policies=kiroshi token_ttl=1h
bao read auth/approle/role/kiroshi/role-id
(umask 077; bao write -force -field=secret_id auth/approle/role/kiroshi/secret-id > kiroshi-openbao-secret-id)
```

The last command writes the login's secret to a file that only your account can read. Move `kiroshi-openbao-secret-id` to where the Controller can read it, such as `/etc/kiroshi/openbao-secret-id`, make the Controller's account its owner and keep its mode at 600.

## 2. Connect the Controller

Add the connection to the Controller's configuration file. `<role-id>` is what `bao read` printed.

```yaml
vault:
  address: https://bao.example.com:8200
  mount: kv
  write-path: kiroshi
  auth:
    mode: approle
    role-id: <role-id>
    secret-id-file: /etc/kiroshi/openbao-secret-id
```

`write-path` is where in the mount Kiroshi writes, and `kiroshi` is its default. The policy has to name the same path. The [CLI and configuration reference](cli-and-configuration.md) lists every other setting and login.

Run `kiroshi config validate`, then restart the Controller. Kiroshi uses OpenBao only with both an address and a login. An address alone, such as an exported `BAO_ADDR`, changes nothing.

A credential that the Controller kept before stays in its file and keeps working. It moves to OpenBao when a service owner enters it again.

## 3. Enter a credential

1. On the Controller's page, choose the plugin under **Plugins**, and then **Settings**. Each service that the plugin calls is under **Connections**.
2. Enter the service's address. Below **Enter it here**, the page names the path in OpenBao where Kiroshi keeps the credential. Paste the credential.
3. Choose **Save connection**. The page then says **Kept in OpenBao at**, with the path and the key.

[Connect a plugin to a service](manage-plugins-and-policies.md#connect-a-plugin-to-a-service) shows the page and says which addresses Kiroshi calls.

To check it in OpenBao, show the versions of the credential, which does not show the credential itself. `<connection>` is the last part of the path on the page, such as `example.tracker.issues`:

```sh
bao kv metadata get -mount=kv kiroshi/connections/<connection>
```

The credential has the key `credential`. The key `kiroshi-write` beside it holds a random ID, by which Kiroshi recognizes what it wrote itself. Kiroshi never shows a credential after it was entered.

The [token of a GitHub organization](manage-plugins-and-policies.md#list-the-plugins-of-a-github-organization) is kept the same way, at `kiroshi/github/<organization>` with the key `token`. Everything below holds for it as well. Its dialogs are on **Add a plugin**.

## Use a secret that is already in OpenBao

On the plugin's page, choose **Use one that is in OpenBao already** and enter its path and key instead of the credential. Leave **Mount** empty when the secret is in the mount that Kiroshi is connected to. Kiroshi then reads that secret and never changes or deletes it. Let the policy read the path too:

```hcl
path "kv/data/team/tracker" {
  capabilities = ["read"]
}
```

A policy that only reads is enough when every secret is entered this way.

## Replace or withdraw a credential

Write the new value to the same path and key. In Bash or Zsh, run this, paste the credential and press **Enter**. The terminal does not show it, and it is in no command line and no history:

```sh
read -rs credential
printf %s "$credential" | bao kv put -mount=kv kiroshi/connections/<connection> credential=-
unset credential
```

Kiroshi reads a credential each time it uses it, so the next call has the new one and nothing needs a restart. When you delete the credential in OpenBao, calls that need it fail until there is another one.

Kiroshi replaces and deletes only what it wrote itself. After you change a credential in OpenBao, go on changing it there. To let Kiroshi write it again, delete it with `bao kv delete`, choose **Replace it** on the plugin's page and enter it.

Entering another path deletes the credential that Kiroshi wrote before, once the new one is in use. When OpenBao does not allow that, the Controller's log says so, and Kiroshi deletes it with the connection. Removing a connection deletes its credential in OpenBao when Kiroshi wrote the latest version. OpenBao keeps the versions before it, as it does for every secret in KV version 2. `bao kv metadata delete` removes all of them.

## When Kiroshi refuses a credential

The page says what is wrong and names the path. The API answers with one of these reasons:

| Reason in the answer | What to do |
| --- | --- |
| `secret_refused` | OpenBao does not let Kiroshi write or delete there, or the mount has KV version 1. Correct the policy or the mount, or save the secret in OpenBao yourself and enter its path and key |
| `secret_changed` | OpenBao holds a secret there that Kiroshi did not write. Change it in OpenBao, or delete it there and enter the credential again |
| `secret_unreadable` | Kiroshi can read no secret at the path and key you entered. Check both, and that the policy allows reading the path |
| `secrets_unreachable` | OpenBao does not answer, or refuses Kiroshi's login. Check the address and the login in the Controller's log, then enter the credential again |

The address and the credential that were in use before stay in use.
