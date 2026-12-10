import { account } from "./account";
import { app } from "./app";
import { common } from "./common";
import { hosts } from "./hosts";
import { mock } from "./mock";
import { session } from "./session";

export const en = { ...common, ...app, ...hosts, ...session, ...account, ...mock };
