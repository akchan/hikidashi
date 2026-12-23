// 画面の CSP は eval を禁じているので、zod に試させない。スキーマを作る前に読み込むこと
import { config } from "zod";

config({ jitless: true });
