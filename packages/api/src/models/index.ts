import Activity from './activity';
import Attachment from './attachment';
import Backlink from './backlink';
import Bookmark from './bookmark';
import Comment from './comment';
// import with allow-js flag
import Config from './config';
import Feed from './feed';
import FeedDelivery from './feed-delivery';
import FeedNotification from './feed-notification';
import FeedNotificationPref from './feed-notification-pref';
import ImportRun from './import-run';
import MigrationApplication from './migration-application';
import Notification from './notification';
import OAuthAuthorizationCode from './oauth-authorization-code';
import OAuthAuthorizationContext from './oauth-authorization-context';
import OAuthClient from './oauth-client';
import OAuthDeviceCode from './oauth-device-code';
import OAuthRefreshToken from './oauth-refresh-token';
import OAuthTokenFamilyRevocation from './oauth-token-family-revocation';
import Like from './like';
import Page from './page';
import PageDeletionRecord from './page-deletion-record';
import PageHistoryEvent from './page-history-event';
import PageHistoryOperation from './page-history-operation';
import PageRead from './page-read';
import PageReadBaseline from './page-read-baseline';
import PageYjsUpdate from './page-yjs-update';
import PendingAuthRegistration from './pending-auth-registration';
import { RoleExternalKey } from './role-external-key';
import PersonalAccessToken from './personal-access-token';
import PluginRenderCache from './plugin-render-cache';
import Revision from './revision';
import SearchQueryRecord from './search-query-record';
import Seen from './seen';
import Share from './share';
import User from './user';
import UserActivation from './user-activation';
import UserIdentity from './user-identity';
import Watcher from './watcher';
import WebAuthnChallenge from './webauthn-challenge';

export default {
  Page,
  PageDeletionRecord,
  PageHistoryEvent,
  PageHistoryOperation,
  User,
  UserIdentity,
  PendingAuthRegistration,
  UserActivation,
  Revision,
  Backlink,
  Bookmark,
  Like,
  Seen,
  PageRead,
  PageReadBaseline,
  Comment,
  Attachment,
  Share,
  Activity,
  Notification,
  Watcher,
  Feed,
  FeedNotification,
  FeedNotificationPref,
  FeedDelivery,
  Config,
  MigrationApplication,
  ImportRun,
  PluginRenderCache,
  PageYjsUpdate,
  PersonalAccessToken,
  RoleExternalKey,
  OAuthClient,
  OAuthAuthorizationCode,
  OAuthAuthorizationContext,
  OAuthDeviceCode,
  OAuthRefreshToken,
  OAuthTokenFamilyRevocation,
  SearchQueryRecord,
  WebAuthnChallenge,
};
