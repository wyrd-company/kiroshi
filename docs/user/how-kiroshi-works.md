---
title: How Kiroshi works
product: kiroshi
order: 6
---

# How Kiroshi works

T3 Code Desktop can load its window from an address that you choose. Kiroshi serves such a window: T3 Code's own, with places for plugins. Desktop, your T3 Code servers and your accounts at providers stay as they are, and Desktop can go back to its own window at any time.

## The parts

- **The frontend** is what you see. Each Kiroshi release builds it from one release of T3 Code, so it matches that release of Desktop. Kiroshi signs every file with a key of its own, and Desktop refuses a file that this key did not sign.
- **The Controller** serves the frontend, signs people in, keeps the plugins, their settings and their data, and has a page for service owners. A team shares one.
- **An Agent** runs beside a T3 Code server, so that plugins can work there: read files, run programs and give tools to coding agents. It connects to the Controller and opens no port.
- **Combined mode** is a Controller and an Agent in one program, for one person or a Dev Container.

## Who decides

A service owner adds a plugin and chooses who uses it and where it runs. Adding it is the consent for everyone: the page says before what the plugin uses, and Kiroshi refuses it anything else. Nobody is asked again, neither people nor agents. Each person turns off what is not required, hides what they do not want to see, and changes their own settings.

When a team uses an identity provider, three layers lie on top of each other: signing in, then what a required plugin needs from you, then T3 Code. You reach each one only through the one above it. What was running in T3 Code goes on underneath.

## Who things belong to

What a plugin does and keeps belongs to the thread it is about. Everyone who opens the thread sees the same, and what its coding agents do with a plugin's tools is the thread's too. What is about no single thread belongs to the team. A person owns two things only: how their own window looks, and what is theirs by nature, such as their name.

## What plugins can reach

Each call of a plugin runs in a process of its own, with limits on memory and time, and Kiroshi's own data is behind what the plugin declared. **That does not lock up JavaScript.** A plugin's code runs as the account that runs Kiroshi, and can read what this account can read. Its part in the frontend can do what T3 Code's window can. That is why adding a plugin means trusting its publisher.

A plugin in WebAssembly reaches nothing but what Kiroshi gives it.
