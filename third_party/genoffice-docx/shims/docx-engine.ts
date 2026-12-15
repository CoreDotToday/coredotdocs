// coredotdocs shim (not from GenOffice): `@genoffice/docx-engine`의 입구.
// 엔진의 index를 그대로 다시 내보내되, 문서를 읽는 parseDocx만 engine-bridge를 거치게 한다: 엔진과 렌더러의 가져온 커밋이 달라
// 뜻이 바뀐 필드를 렌더러가 기대하는 꼴로 맞춘다 (engine-bridge.ts 머리말). 엔진 자체 테스트는 이 입구를 쓰지 않는다.
import { parseDocx as engineParseDocx } from '../packages/docx-engine/src/index'
import { bridgeParsedDoc } from './engine-bridge'

export * from '../packages/docx-engine/src/index'
export { bridgeParsedDoc, MATHTYPE_LABEL } from './engine-bridge'

export const parseDocx: typeof engineParseDocx = async (...args) => bridgeParsedDoc(await engineParseDocx(...args))
