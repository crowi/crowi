import { EventEmitter } from 'node:events';
import Debug from 'debug';
import Crowi from 'src/crowi';
import { UserDocument } from 'src/models/user';
import { drainUserActivation } from 'src/services/auth-registration';

const debug = Debug('crowi:events:user');

export default class UserEvent extends EventEmitter {
  public crowi: Crowi;

  constructor(crowi: Crowi) {
    super();
    this.crowi = crowi;
  }

  /**
   * Every path that makes an account active records its durable activation marker before the account is saved active
   * (S-1), so the home Page side effect is always the marker's drain: never a rename of a Page that already holds the
   * path, and never a reason for the activation itself to fail. A drain that cannot finish stays recorded on the
   * marker for the next sign-in or an administrator retry.
   */
  async onActivated(user: UserDocument) {
    const UserActivation = this.crowi.model('UserActivation');
    await UserActivation.ensurePendingMarker(user._id);
    const outcome = await drainUserActivation(this.crowi, user._id);
    if (outcome.state !== 'done') debug('user home page not ready: %s', outcome.state);
  }
}
