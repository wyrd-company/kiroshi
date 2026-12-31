---
kiroshi: minor
---

Let a plugin ask for the email address that a person signs in with. An owner can then name people in a plugin's settings, and the plugin finds out who is who without believing what somebody types. The plugin learns the address of the person who uses it and of nobody else. It learns none when the sign-in provider says that it did not verify the address, when two people sign in with the same one, while the person is not signed in, such as in a job, and until a person has signed in once with this version. Before they add such a plugin, owners read **See the email address that a person signs in with, when they use the plugin**. For plugin authors, `account.read` is a host operation of `backendContract` `1.6`.
