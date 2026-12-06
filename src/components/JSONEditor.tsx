import { HttpMethodType, HttpType } from '@/schemas';
import Editor from './Editor';
import HTTP from './HTTP';
import TabList from './TabList';

interface JSONEditorProps {
    json?: string;
    http?: HttpType;
    httpRestoreKey?: number;
    handleJSONChange: (value: string | undefined) => void;
    handleHTTPChange: (method: HttpMethodType, url?: string, headers?: string, body?: string) => void;
}

const JSONEditor: React.FC<JSONEditorProps> = ({ json, http, httpRestoreKey, handleJSONChange, handleHTTPChange }) => {
    return (
        <TabList tabs={[
            { label: "JSON", value: "editor", active: !!json, content: <Editor handleChange={handleJSONChange} value={json ?? ''} language="json" readOnly={false} /> },
            { label: "HTTP", value: "http", active: !!http, content: <HTTP key={httpRestoreKey} handleHttp={handleHTTPChange} value={http} /> },
        ]} />
    )
}

export default JSONEditor;
