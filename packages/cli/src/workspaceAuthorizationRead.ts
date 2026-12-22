/** How assertWorkspaceAuthorizationCurrent refuses an authorization older than the accepted record: a code inside the
 * setup host scope, a sentence everywhere else, including the relay and the session child. */
const SUPERSEDED = ['workspace_authorization_replay_superseded',
  'Server workspace policy authorization is older than the last accepted authorization.'];

/** The standing relay renews each workspace authorization about once a minute: it writes the accepted record first,
 * then the policy file. A caller that loads the file and compares it with the record can fall inside a renewal and
 * hold the older copy, so it loads both again. A file that stays older is still refused, as is every other error. */
export async function readCurrentWorkspaceAuthorization<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {return await read();}
    catch (error) {
      if (attempt === 5 || !(error instanceof Error) || !SUPERSEDED.includes(error.message)) throw error;
      await new Promise<void>(resolveWait => {setTimeout(resolveWait, 250);});
    }
  }
}
