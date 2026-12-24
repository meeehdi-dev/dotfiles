import { homedir } from 'node:os'
import { join } from 'node:path'

// Commands run by pi have no terminal: let ssh ask for a key passphrase in a dialog. The bash tool copies process.env.
export default function () {
  process.env.SSH_ASKPASS = join(homedir(), '.local/bin/ssh-askpass-mac')
  process.env.SSH_ASKPASS_REQUIRE = 'force'
}
