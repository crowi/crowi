import type { CollabPageAccessCheck } from '@crowi/collab';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { isValidObjectId } from 'src/util/ts-rest-helpers';

/**
 * The collab layer's view of "may this user still open this page": the same
 * lookup the wsToken route runs before minting (`findPageByIdAndGrantedUser`
 * — grant, draft author, mid-move), so a live connection is held to exactly
 * the access that would mint it a token today.
 */
export function createCollabPageAccessCheck(crowi: Crowi): CollabPageAccessCheck {
  return async (pageId, userId) => {
    if (!isValidObjectId(pageId) || !isValidObjectId(userId)) return false;
    const Page = crowi.model('Page');
    try {
      // The grant rule reads only the user's id.
      const user = { _id: new Types.ObjectId(userId) } as unknown as UserDocument;
      const page = await Page.findPageByIdAndGrantedUser(pageId, user);
      return page != null;
    } catch {
      return false;
    }
  };
}
