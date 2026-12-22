# Reproducible terminal recording for Kiroshi's Getting Started workflow and wyrd.foo hero.
# Run from the repository root: vhs docs/user/assets/demo.tape
Output docs/user/assets/demo.gif

Set Shell "bash"
Set FontSize 16
Set Width 1040
Set Height 560
Set Padding 20
Set Theme "Catppuccin Mocha"
Set TypingSpeed 35ms

Hide
Type "export DEMO_DIR=$(mktemp -d) && mkdir -p $DEMO_DIR/build $DEMO_DIR/state && chmod 700 $DEMO_DIR/state && printf '<!doctype html><title>Kiroshi</title>\n' > $DEMO_DIR/build/index.html && export PS1='$ '"
Enter
Type 'kiroshi() { node packages/service/bin/kiroshi-service.mjs "$@"; }'
Enter
Type "clear"
Enter
Sleep 400ms
Show

Type "# 1. Check Kiroshi version and notices"
Enter
Sleep 300ms
Type "kiroshi version --json"
Enter
Sleep 1500ms

Type "# 2. Start a personal loopback Controller"
Enter
Sleep 300ms
Type "kiroshi serve --state $DEMO_DIR/state --build $DEMO_DIR/build --origin http://127.0.0.1:13780 >/tmp/kiroshi-demo.log 2>&1 &"
Enter
Type "KP=$!; sleep 1 && head -n 2 /tmp/kiroshi-demo.log"
Enter
Sleep 2000ms

Type "# 3. Verify /healthz and signing fingerprint"
Enter
Sleep 300ms
Type "curl -fsS http://127.0.0.1:13780/healthz && echo"
Enter
Sleep 1500ms
Type "kiroshi fingerprint --state $DEMO_DIR/state"
Enter
Sleep 1500ms

Type "# 4. Stop cleanly"
Enter
Sleep 300ms
Type "kill -TERM $KP && wait $KP; echo exited:$?"
Enter
Sleep 1500ms

Hide
Type "rm -rf $DEMO_DIR /tmp/kiroshi-demo.log"
Enter
