import { describe, it, expect } from 'vitest';
import { normalizeXml, parseXml } from './officeXml';

describe('parseXml', () => {
  it('reads single- and double-quoted attributes, spaces around =, CDATA and entities alike', () => {
    const seen: string[] = [];
    let text = '';
    parseXml(`<?xml version='1.0'?><!-- c --><a x = 'one' y="t&amp;&quot;" ><b><![CDATA[a < b & c]]></b><b>a &lt; b &#38; c</b></a>`, {
      open: (name, attributes) => { text = ''; seen.push(`${name}${JSON.stringify(attributes)}`); },
      text: (data) => { text += data; },
      close: (name) => { if (name === 'b') seen.push(`text ${text}`); },
    });
    expect(seen).toEqual(['a{"x":"one","y":"t&\\""}', 'b{}', 'text a < b & c', 'b{}', 'text a < b & c']);
  });

  it('gives the names of known namespaces under one prefix, whatever prefix or default namespace the part uses', () => {
    const names = (xml: string) => {
      const out: string[] = [];
      parseXml(xml, { open: (name, attributes) => out.push(name, ...Object.keys(attributes)) });
      return out;
    };
    const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    expect(names(`<x:sheet xmlns:x="${main}" xmlns:q="${rel}" name="A" q:id="rId1"/>`)).toEqual(['sheet', 'name', 'r:id']);
    expect(names(`<sheet xmlns="${main}" xmlns:r="${rel}" name="A" r:id="rId1"/>`)).toEqual(['sheet', 'name', 'r:id']);
    // An unprefixed attribute is in no namespace; a prefix that is not declared stays as written.
    expect(names(`<sheet xmlns="${main}" id="1" w:id="2"/>`)).toEqual(['sheet', 'id', 'w:id']);
  });
});

describe('normalizeXml', () => {
  it('writes equivalent XML the same way', () => {
    const plain = '<a x="1"><b>t &amp; u</b><c/></a>';
    expect(normalizeXml(plain)).toBe(plain);
    expect(normalizeXml(`<?xml version="1.0"?><!-- c --><a  x = '1' ><b><![CDATA[t & u]]></b><c></c></a>`)).toBe(plain);
  });
});

describe('mc:Fallback', () => {
  const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
  const events = (xml: string) => {
    const out: string[] = [];
    parseXml(xml, {
      open: (name) => out.push(`<${name}>`),
      text: (data) => out.push(data),
      close: (name) => out.push(`</${name}>`),
    });
    return out.join('');
  };
  const around = (fallback: string) => `<a><mc:AlternateContent><mc:Choice Requires="x">one</mc:Choice>${fallback}</mc:AlternateContent><b>two</b><mc:Fallback>late</mc:Fallback><c>three</c></a>`;
  const kept = '<a><mc:AlternateContent><mc:Choice>one</mc:Choice></mc:AlternateContent><b>two</b><c>three</c></a>';

  it.each([
    ['an empty element', '<mc:Fallback/>'],
    ['an empty pair', '<mc:Fallback></mc:Fallback>'],
    ['one with content', '<mc:Fallback><b>old</b> rendering</mc:Fallback>'],
    ['one holding another', '<mc:Fallback><mc:AlternateContent><mc:Choice>deep</mc:Choice><mc:Fallback/></mc:AlternateContent>tail</mc:Fallback>'],
  ])('leaves out %s and nothing after it', (_form, fallback) => {
    expect(events(around(fallback))).toBe(kept);
  });

  it('is recognised by its namespace under any prefix, and by the usual prefix when the part declares none', () => {
    expect(events(`<a xmlns:compat="${mc}"><compat:Fallback>old</compat:Fallback><b>kept</b></a>`)).toBe('<a><b>kept</b></a>');
    expect(events(`<a xmlns="${mc}"><Fallback>old</Fallback><Choice>kept</Choice></a>`)).toBe('<mc:a><mc:Choice>kept</mc:Choice></mc:a>');
    expect(events('<a><mc:Fallback>old</mc:Fallback><b>kept</b></a>')).toBe('<a><b>kept</b></a>');
  });

  it('gives the namespaces declared inside one back when it ends', () => {
    const main = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    expect(events(`<x:p xmlns:x="${main}"><mc:Fallback xmlns:x="urn:example:other"><x:r/></mc:Fallback><x:r/></x:p>`)).toBe('<w:p><w:r></w:r></w:p>');
  });

  it('is absent from the normalized text, with the content after an empty one in place', () => {
    expect(normalizeXml('<a><mc:Fallback/><b>kept</b><mc:Fallback>old</mc:Fallback></a>')).toBe('<a><b>kept</b></a>');
    expect(normalizeXml('<a><mc:Fallback></mc:Fallback><b>kept</b><mc:Fallback>old</mc:Fallback></a>')).toBe('<a><b>kept</b></a>');
  });
});
